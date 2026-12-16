const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = require("http").createServer(app);
const PORT = process.env.PORT || 3000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes("localhost")
    ? false : { rejectUnauthorized: false }
});

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "30kb" }));
app.use(express.urlencoded({ extended: false }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 250, standardHeaders: true, legacyHeaders: false }));
app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "replace-this-before-deploy",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

const pets = [
  ["Nevermore","Secret III",4500,1614],
  ["Hallow Lord","Secret III",3500,144],
  ["King Of Hell","Secret III",2100,324],
  ["Dragon Tamer","Secret III",225,7293],
  ["First Light","Secret II",220,3193],
  ["Forsaken Knight","Secret III",175,2623],
  ["Sand Sovereign","Secret II",140,536],
  ["Infernal Lord","Secret II",125,14840],
  ["Reanimation","Secret II",125,8319],
  ["Crystalline Colossus","Secret II",100,610],
  ["Eternal Emerald","Secret II",100,1194],
  ["King Shroomie","Secret II",100,532],
  ["Shinigami","Secret II",100,5187],
  ["Void Overseer","Secret II",90,10332],
  ["Soul Hunter","Secret II",85,455],
  ["Anubis","Secret II",75,1054],
  ["Autumn Warden","Secret I",30,2266],
  ["Cinder Eye","Secret I",30,51981],
  ["Crystal Guardian","Secret I",30,2254],
  ["Diamond Piercer","Secret I",30,1685],
  ["Flame Fungi","Secret I",30,1886],
  ["Oasis Spirit","Secret I",30,1828],
  ["Void Wraith","Secret I",30,17792]
].map(([name, rarity, value, exists]) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g,"-"), name, rarity, value, exists }));

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, roblox_username TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS inventory (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      pet_id TEXT NOT NULL, pet_name TEXT NOT NULL, rarity TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT 'Normal', quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
      unit_value INTEGER NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS trade_requests (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL CHECK(kind IN ('deposit','withdraw')),
      pet_id TEXT NOT NULL, pet_name TEXT NOT NULL, variant TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 100),
      roblox_username TEXT NOT NULL, inventory_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      admin_note TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), reviewed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, creator_id INTEGER NOT NULL REFERENCES users(id),
      opponent_id INTEGER REFERENCES users(id), creator_color TEXT NOT NULL,
      opponent_color TEXT, status TEXT NOT NULL DEFAULT 'waiting'
        CHECK(status IN ('waiting','ready','completed','cancelled')),
      result_color TEXT, winner_id INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(), completed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_games_status ON games(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_status ON trade_requests(status, created_at DESC);
    CREATE TABLE IF NOT EXISTS bot_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      started_at TIMESTAMPTZ,
      last_run_at TIMESTAMPTZ,
      last_message TEXT NOT NULL DEFAULT 'Bot is stopped.'
    );
    INSERT INTO bot_control(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS bot_activity (
      id BIGSERIAL PRIMARY KEY,
      request_id INTEGER REFERENCES trade_requests(id) ON DELETE SET NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

function safeUser(u) {
  return { id: u.id, username: u.username, robloxUsername: u.roblox_username || null,
    isAdmin: !!(process.env.ADMIN_USERNAME && u.username.toLowerCase() === process.env.ADMIN_USERNAME.toLowerCase()) };
}
async function auth(req,res,next) {
  if (!req.session.userId) return res.status(401).json({ error: "Sign in first." });
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0]) { req.session.destroy(()=>{}); return res.status(401).json({error:"Session expired."}); }
  req.user = rows[0]; next();
}
function admin(req,res,next) {
  const adminName = process.env.ADMIN_USERNAME;
  if (!adminName || req.user.username.toLowerCase() !== adminName.toLowerCase())
    return res.status(403).json({error:"Admin access is not enabled for this account."});
  next();
}
const asyncRoute = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);

// The website bot screens the queue and flags invalid requests. It deliberately
// does not log into Roblox, accept trades, or claim a transfer happened.
let botBusy = false;
async function runBotQueue() {
  if (botBusy) return;
  botBusy = true;
  try {
    const { rows: stateRows } = await pool.query("SELECT enabled FROM bot_control WHERE id=1");
    if (!stateRows[0]?.enabled) return;
    const { rows } = await pool.query("SELECT * FROM trade_requests WHERE status='pending' ORDER BY created_at ASC LIMIT 100");
    for (const request of rows) {
      if (request.kind === "deposit") {
        const pet = pets.find(p => p.id === request.pet_id);
        if (!pet) {
          const note = "Auto-rejected by queue bot: pet is not in the approved value list.";
          await pool.query("UPDATE trade_requests SET status='rejected',admin_note=$1,reviewed_at=NOW() WHERE id=$2 AND status='pending'", [note, request.id]);
          await pool.query("INSERT INTO bot_activity(request_id,message) VALUES($1,$2)", [request.id, `Request #${request.id}: unlisted pet rejected.`]);
        } else if (!request.admin_note) {
          const note = "Bot checked: pet is on the approved list. Waiting for an admin to verify the Roblox deposit before crediting inventory.";
          await pool.query("UPDATE trade_requests SET admin_note=$1 WHERE id=$2 AND status='pending' AND admin_note IS NULL", [note, request.id]);
          await pool.query("INSERT INTO bot_activity(request_id,message) VALUES($1,$2)", [request.id, `Request #${request.id}: valid deposit queued for manual trade confirmation.`]);
        }
      } else if (request.kind === "withdraw" && !request.admin_note) {
        const note = "Bot checked: withdrawal request queued. An admin must send the Roblox trade and confirm it before inventory is deducted.";
        await pool.query("UPDATE trade_requests SET admin_note=$1 WHERE id=$2 AND status='pending' AND admin_note IS NULL", [note, request.id]);
        await pool.query("INSERT INTO bot_activity(request_id,message) VALUES($1,$2)", [request.id, `Request #${request.id}: withdrawal checked and queued for manual fulfillment.`]);
      }
    }
    await pool.query("UPDATE bot_control SET last_run_at=NOW(),last_message=$1 WHERE id=1", [rows.length ? `Checked ${rows.length} request(s).` : "Running. No new requests to check."]);
  } catch (error) {
    console.error("Queue bot error:", error);
    await pool.query("UPDATE bot_control SET last_run_at=NOW(),last_message=$1 WHERE id=1", ["Queue check failed; see server logs."]).catch(()=>{});
  } finally { botBusy = false; }
}
setInterval(runBotQueue, 15000);

app.get("/api/health", (req,res)=>res.json({ok:true}));
app.get("/api/pets", (req,res)=>res.json({source:"Demand.gg Tap Sim Reborn values", checkedAt:"2026-12-15", pets}));
app.get("/api/me", asyncRoute(async(req,res)=>{
  if (!req.session.userId) return res.json({user:null});
  const {rows}=await pool.query("SELECT * FROM users WHERE id=$1",[req.session.userId]);
  res.json({user:rows[0]?safeUser(rows[0]):null});
}));
app.post("/api/register", asyncRoute(async(req,res)=>{
  const username=String(req.body.username||"").trim();
  const password=String(req.body.password||"");
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return res.status(400).json({error:"Username must be 3–20 letters, numbers, or underscores."});
  if (password.length<10 || password.length>100) return res.status(400).json({error:"Password must be at least 10 characters."});
  const hash=await bcrypt.hash(password,12);
  try {
    const {rows}=await pool.query("INSERT INTO users(username,password_hash) VALUES($1,$2) RETURNING *",[username,hash]);
    req.session.userId=rows[0].id; res.json({user:safeUser(rows[0])});
  } catch(e) { if(e.code==="23505") return res.status(409).json({error:"That username is already taken."}); throw e; }
}));
app.post("/api/login", asyncRoute(async(req,res)=>{
  const username=String(req.body.username||"").trim();
  const {rows}=await pool.query("SELECT * FROM users WHERE lower(username)=lower($1)",[username]);
  if(!rows[0] || !(await bcrypt.compare(String(req.body.password||""),rows[0].password_hash)))
    return res.status(401).json({error:"Incorrect username or password."});
  req.session.userId=rows[0].id; res.json({user:safeUser(rows[0])});
}));
app.post("/api/logout",(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.post("/api/profile/roblox",auth,asyncRoute(async(req,res)=>{
  const name=String(req.body.robloxUsername||"").trim();
  if(!/^[A-Za-z0-9_]{3,20}$/.test(name)) return res.status(400).json({error:"Enter a valid Roblox username."});
  await pool.query("UPDATE users SET roblox_username=$1 WHERE id=$2",[name,req.user.id]);
  res.json({ok:true});
}));
app.get("/api/inventory",auth,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query("SELECT * FROM inventory WHERE user_id=$1 ORDER BY created_at DESC",[req.user.id]);
  res.json({items:rows});
}));
app.post("/api/requests/deposit",auth,asyncRoute(async(req,res)=>{
  const pet=pets.find(p=>p.id===req.body.petId);
  const variant=String(req.body.variant||"Normal");
  const quantity=Number(req.body.quantity||1);
  const roblox=String(req.body.robloxUsername||req.user.roblox_username||"").trim();
  if(!pet) return res.status(400).json({error:"Choose a listed, valued secret pet."});
  if(!["Normal","Golden","Diamond","Rainbow"].includes(variant)) return res.status(400).json({error:"Invalid variant."});
  if(!Number.isInteger(quantity)||quantity<1||quantity>100) return res.status(400).json({error:"Quantity must be 1–100."});
  if(!/^[A-Za-z0-9_]{3,20}$/.test(roblox)) return res.status(400).json({error:"Add your Roblox username first."});
  const {rows}=await pool.query(`INSERT INTO trade_requests(user_id,kind,pet_id,pet_name,variant,quantity,roblox_username)
    VALUES($1,'deposit',$2,$3,$4,$5,$6) RETURNING id,status`,[req.user.id,pet.id,pet.name,variant,quantity,roblox]);
  res.json({request:rows[0],message:"Request submitted. Your inventory changes only after an admin verifies the incoming Roblox trade."});
}));
app.post("/api/requests/withdraw",auth,asyncRoute(async(req,res)=>{
  const inventoryId=Number(req.body.inventoryId), quantity=Number(req.body.quantity||1);
  const roblox=String(req.body.robloxUsername||req.user.roblox_username||"").trim();
  const {rows}=await pool.query("SELECT * FROM inventory WHERE id=$1 AND user_id=$2",[inventoryId,req.user.id]);
  const item=rows[0];
  if(!item) return res.status(404).json({error:"Inventory item not found."});
  if(!Number.isInteger(quantity)||quantity<1||quantity>item.quantity) return res.status(400).json({error:"Invalid quantity."});
  if(!/^[A-Za-z0-9_]{3,20}$/.test(roblox)) return res.status(400).json({error:"Add your Roblox username first."});
  const {rows:r}=await pool.query(`INSERT INTO trade_requests(user_id,kind,pet_id,pet_name,variant,quantity,roblox_username,inventory_id)
    VALUES($1,'withdraw',$2,$3,$4,$5,$6,$7) RETURNING id,status`,
    [req.user.id,item.pet_id,item.pet_name,item.variant,quantity,roblox,item.id]);
  res.json({request:r[0],message:"Withdrawal request submitted. Items remain in your inventory until the outgoing trade is verified."});
}));
app.get("/api/requests",auth,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query("SELECT id,kind,pet_name,variant,quantity,status,admin_note,created_at FROM trade_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",[req.user.id]);
  res.json({requests:rows});
}));
app.get("/api/admin/bot",auth,admin,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query("SELECT enabled,started_at,last_run_at,last_message FROM bot_control WHERE id=1");
  const {rows:activity}=await pool.query("SELECT id,request_id,message,created_at FROM bot_activity ORDER BY created_at DESC LIMIT 12");
  res.json({bot:rows[0],activity});
}));
app.post("/api/admin/bot",auth,admin,asyncRoute(async(req,res)=>{
  const enabled=!!req.body.enabled;
  await pool.query("UPDATE bot_control SET enabled=$1,started_at=CASE WHEN $1 THEN NOW() ELSE NULL END,last_message=$2 WHERE id=1",
    [enabled,enabled?"Bot started. Screening website requests every 15 seconds.":"Bot stopped by admin."]);
  await pool.query("INSERT INTO bot_activity(message) VALUES($1)",[enabled?"Admin started the website queue bot.":"Admin stopped the website queue bot."]);
  if(enabled) await runBotQueue();
  const {rows}=await pool.query("SELECT enabled,started_at,last_run_at,last_message FROM bot_control WHERE id=1");
  res.json({bot:rows[0]});
}));
app.get("/api/admin/requests",auth,admin,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query(`SELECT r.*,u.username FROM trade_requests r JOIN users u ON u.id=r.user_id
    ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 150`);
  res.json({requests:rows});
}));
app.post("/api/admin/requests/:id/review",auth,admin,asyncRoute(async(req,res)=>{
  const id=Number(req.params.id), action=req.body.action, note=String(req.body.note||"").slice(0,300);
  if(!["approve","reject"].includes(action)) return res.status(400).json({error:"Choose approve or reject."});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows}=await client.query("SELECT * FROM trade_requests WHERE id=$1 FOR UPDATE",[id]);
    const r=rows[0];
    if(!r || r.status!=="pending") { await client.query("ROLLBACK"); return res.status(409).json({error:"Request is no longer pending."}); }
    if(action==="approve" && r.kind==="deposit") {
      const pet=pets.find(p=>p.id===r.pet_id);
      await client.query(`INSERT INTO inventory(user_id,pet_id,pet_name,rarity,variant,quantity,unit_value)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[r.user_id,r.pet_id,r.pet_name,pet?.rarity||"Secret",r.variant,r.quantity,pet?.value||0]);
    }
    if(action==="approve" && r.kind==="withdraw") {
      const {rows:items}=await client.query("SELECT * FROM inventory WHERE id=$1 AND user_id=$2 FOR UPDATE",[r.inventory_id,r.user_id]);
      const item=items[0];
      if(!item || item.quantity<r.quantity) throw new Error("Inventory quantity changed; cannot approve this withdrawal.");
      if(item.quantity===r.quantity) await client.query("DELETE FROM inventory WHERE id=$1",[item.id]);
      else await client.query("UPDATE inventory SET quantity=quantity-$1 WHERE id=$2",[r.quantity,item.id]);
    }
    await client.query("UPDATE trade_requests SET status=$1,admin_note=$2,reviewed_at=NOW() WHERE id=$3",
      [action==="approve"?"approved":"rejected",note,id]);
    await client.query("COMMIT"); res.json({ok:true});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));
app.get("/api/games",asyncRoute(async(req,res)=>{
  const {rows}=await pool.query(`SELECT g.id,g.creator_color,g.opponent_color,g.status,g.result_color,g.winner_id,g.created_at,
    a.username AS creator,b.username AS opponent FROM games g JOIN users a ON a.id=g.creator_id
    LEFT JOIN users b ON b.id=g.opponent_id WHERE g.status IN ('waiting','ready','completed')
    ORDER BY CASE WHEN g.status='waiting' THEN 0 WHEN g.status='ready' THEN 1 ELSE 2 END,g.created_at DESC LIMIT 60`);
  res.json({games:rows});
}));
app.post("/api/games",auth,asyncRoute(async(req,res)=>{
  const color=String(req.body.color||"");
  if(!["Red","Black","Gold"].includes(color)) return res.status(400).json({error:"Choose a wheel color."});
  const id=crypto.randomBytes(5).toString("hex").toUpperCase();
  await pool.query("INSERT INTO games(id,creator_id,creator_color) VALUES($1,$2,$3)",[id,req.user.id,color]);
  res.json({id});
}));
app.post("/api/games/:id/join",auth,asyncRoute(async(req,res)=>{
  const color=String(req.body.color||"");
  if(!["Red","Black","Gold"].includes(color)) return res.status(400).json({error:"Choose a wheel color."});
  const {rows}=await pool.query("UPDATE games SET opponent_id=$1,opponent_color=$2,status='ready' WHERE id=$3 AND status='waiting' AND creator_id<>$1 RETURNING id",
    [req.user.id,color,req.params.id]);
  if(!rows[0]) return res.status(409).json({error:"That game is no longer available."});
  res.json({ok:true});
}));
app.post("/api/games/:id/spin",auth,asyncRoute(async(req,res)=>{
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows}=await client.query("SELECT * FROM games WHERE id=$1 FOR UPDATE",[req.params.id]);
    const g=rows[0];
    if(!g || g.status!=="ready") { await client.query("ROLLBACK"); return res.status(409).json({error:"Game is not ready to spin."}); }
    if(req.user.id!==g.creator_id && req.user.id!==g.opponent_id) { await client.query("ROLLBACK"); return res.status(403).json({error:"You are not in this game."}); }
    const result=["Red","Black","Gold"][crypto.randomInt(0,3)];
    const creatorWins=result===g.creator_color;
    const opponentWins=result===g.opponent_color;
    let winner=null;
    if(creatorWins&&!opponentWins) winner=g.creator_id;
    else if(opponentWins&&!creatorWins) winner=g.opponent_id;
    else if(creatorWins&&opponentWins) winner=null;
    else winner=null;
    await client.query("UPDATE games SET status='completed',result_color=$1,winner_id=$2,completed_at=NOW() WHERE id=$3",[result,winner,g.id]);
    await client.query("COMMIT");
    res.json({result,winnerId:winner,draw:!winner});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}));
app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.use((err,req,res,next)=>{
  console.error(err);
  res.status(500).json({error:process.env.NODE_ENV==="production"?"Server error. Please try again.":err.message});
});
initDb().then(()=>server.listen(PORT,()=>console.log(`TapSim Flip running on ${PORT}`)))
  .catch(err=>{console.error("Database initialization failed:",err);process.exit(1);});
