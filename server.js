const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "Etherrien127";
const DATA_FILE = path.join(__dirname, "data.json");
const PUBLIC_DIR = path.join(__dirname, "public");

app.use(express.json({ limit: "100kb" }));
app.use(express.static(PUBLIC_DIR));

function loadData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return { users: parsed.users || {}, requests: Array.isArray(parsed.requests) ? parsed.requests : [] };
  } catch { return { users: {}, requests: [] }; }
}
let db = loadData();
function saveData() {
  const temp = DATA_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(db, null, 2));
  fs.renameSync(temp, DATA_FILE);
}

const challenges = new Map();
const sessions = new Map();
const words = ["amber","bamboo","cobalt","daisy","ember","frost","galaxy","harbor","ivory","jungle","kiwi","lantern","maple","nebula","ocean","pebble","quartz","raven","sunset","timber","velvet","willow","xenon","yellow","zephyr","comet","drift","echo","feather","glimmer","honey","island","juniper","kite","lunar","meadow","nova","orchid","puzzle","ripple","silver","thunder","umber","violet","winter","yonder","acorn","breeze","canyon","doodle"];
function makeWords() {
  const out = [];
  while (out.length < 6) { const w = words[crypto.randomInt(words.length)]; if (!out.includes(w)) out.push(w); }
  return out;
}
function getSessionId(req) {
  return req.headers.cookie?.split(";").map(x => x.trim()).find(x => x.startsWith("pf_session="))?.slice(11);
}
function requireAuth(req, res, next) {
  const user = sessions.get(getSessionId(req));
  if (!user) return res.status(401).json({ error: "Please verify your Roblox account first." });
  req.user = user; next();
}
function requireAdmin(req, res, next) {
  if (!req.user.isAdmin) return res.status(403).json({ error: "Admin access only." });
  next();
}
async function robloxUser(username) {
  const r = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!r.ok) throw new Error("Roblox username lookup failed. Try again.");
  const data = await r.json();
  if (!data.data?.length) throw new Error("Roblox username was not found.");
  return data.data[0];
}
async function robloxProfile(userId) {
  const r = await fetch(`https://users.roblox.com/v1/users/${userId}`);
  if (!r.ok) throw new Error("Could not read the public Roblox profile. Try again.");
  return r.json();
}

app.post("/api/auth/start", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: "Enter a valid Roblox username." });
    const found = await robloxUser(username);
    const challengeWords = makeWords();
    const challengeId = crypto.randomBytes(32).toString("hex");
    challenges.set(challengeId, { userId: found.id, username: found.name, words: challengeWords, expires: Date.now() + 10 * 60 * 1000 });
    res.json({ challengeId, username: found.name, words: challengeWords, expiresInMinutes: 10 });
  } catch (e) { res.status(400).json({ error: e.message || "Could not start verification." }); }
});
app.post("/api/auth/verify", async (req, res) => {
  try {
    const id = String(req.body.challengeId || "");
    const challenge = challenges.get(id);
    if (!challenge || challenge.expires < Date.now()) return res.status(400).json({ error: "Verification expired. Start again." });
    const profile = await robloxProfile(challenge.userId);
    const description = String(profile.description || "").toLowerCase();
    const verified = challenge.words.every(w => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(description));
    if (!verified) return res.status(400).json({ error: "The six words do not all appear in your Roblox profile description yet." });
    challenges.delete(id);
    const user = { username: challenge.username, userId: challenge.userId, isAdmin: challenge.username.toLowerCase() === ADMIN_USERNAME.toLowerCase() };
    const sid = crypto.randomBytes(32).toString("hex");
    sessions.set(sid, user);
    res.setHeader("Set-Cookie", `pf_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
    db.users[user.userId] ||= { username: user.username }; saveData();
    res.json({ user });
  } catch (e) { res.status(400).json({ error: e.message || "Verification failed." }); }
});
app.post("/api/logout", (req, res) => {
  const sid = getSessionId(req); if (sid) sessions.delete(sid);
  res.setHeader("Set-Cookie", "pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"); res.json({ ok: true });
});
app.get("/api/me", requireAuth, (req, res) => res.json({ user: req.user, bot: "PFlipStorage" }));

app.post("/api/requests", requireAuth, (req, res) => {
  const type = String(req.body.type || "");
  const rawItems = Array.isArray(req.body.items) ? req.body.items.slice(0, 30) : [];
  const items = rawItems.map(item => {
    if (typeof item === "string") return { name: item.trim().slice(0, 100), quantity: 1 };
    return { name: String(item?.name || "").trim().slice(0, 100), quantity: Math.max(1, Math.min(999, Math.floor(Number(item?.quantity) || 1))) };
  }).filter(item => item.name);
  const gems = Math.max(0, Math.min(999999999999, Math.floor(Number(req.body.gems) || 0)));
  if (!["deposit", "withdraw"].includes(type)) return res.status(400).json({ error: "Invalid request type." });
  if (!items.length && !gems) return res.status(400).json({ error: "Add at least one pet or enter a gem amount." });
  const record = {
    id: crypto.randomBytes(5).toString("hex").toUpperCase(),
    userId: req.user.userId, username: req.user.username, type, items, gems,
    status: "pending", createdAt: new Date().toISOString()
  };
  db.requests.unshift(record); saveData();
  res.json({ request: record, nextStep: type === "deposit" ? "Find PFlipStorage on Roblox and join it in Pet Simulator 99 to arrange the trade." : "Wait for the admin to review your withdrawal request." });
});
app.get("/api/requests", requireAuth, (req, res) => {
  const requests = req.user.isAdmin ? db.requests : db.requests.filter(r => r.userId === req.user.userId);
  res.json({ requests });
});
app.post("/api/admin/requests/:id", requireAuth, requireAdmin, (req, res) => {
  const record = db.requests.find(r => r.id === req.params.id);
  if (!record) return res.status(404).json({ error: "Request not found." });
  const action = String(req.body.action || "");
  if (!["approve", "decline"].includes(action)) return res.status(400).json({ error: "Invalid action." });
  if (record.status !== "pending") return res.status(400).json({ error: "Already reviewed." });
  record.status = action === "approve" ? "approved" : "declined";
  record.reviewedAt = new Date().toISOString(); record.reviewedBy = req.user.username; saveData();
  res.json({ request: record });
});
app.get("*", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));
app.listen(PORT, () => console.log(`PetFlip listening on ${PORT}`));
