'use strict';
/* PetFlip server. No packages to install (Node 18 or newer).
   Run:  node petflip-server.js   then open the address it prints.
   Put this file and petflip-index.html (or index.html) in one folder. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

/* ---------- settings (all optional; set them on your host) ---------- */
const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'Etherrien127').toLowerCase();
const BOT_NAME = process.env.BOT_NAME || 'PFlipStorage';
const BOT_USER_ID = (process.env.BOT_USER_ID || '').replace(/\D/g, '');        /* optional: the bot's Roblox user id */
const PS99_PLACE_ID = (process.env.PS99_PLACE_ID || '8737899170').replace(/\D/g, ''); /* Pet Simulator 99 */
const ROBLOX_USERS = (process.env.ROBLOX_USERS_URL || 'https://users.roblox.com').replace(/\/$/, '');
const ROBLOX_API_KEY = (process.env.ROBLOX_API_KEY || '').trim();   /* Open Cloud key, needed to read profile descriptions */
const ROBLOX_CLOUD = (process.env.ROBLOX_CLOUD_URL || 'https://apis.roblox.com').replace(/\/$/, '');
const BIG_API = (process.env.BIG_API_URL || 'https://ps99.biggamesapi.io').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
/* Free online storage so data survives restarts on hosts that wipe files (Upstash Redis) */
const REMOTE_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const REMOTE_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REMOTE = !!(REMOTE_URL && REMOTE_TOKEN);
const REMOTE_KEY = 'petflip:db';

const SESSION_DAYS = 7, MAX_BODY = 100 * 1024, MAX_PENDING = 5, MAX_ITEMS = 30, MAX_QTY = 999, MAX_GEMS = 1e13;

/* ---------- storage ---------- */
let db = { users: {}, requests: [], sessions: {}, housePets: {}, matches: [] };
function normalizeDb() {
  db.users = db.users && typeof db.users === 'object' ? db.users : {};
  db.requests = Array.isArray(db.requests) ? db.requests : [];
  db.sessions = db.sessions && typeof db.sessions === 'object' ? db.sessions : {};
  db.housePets = db.housePets && typeof db.housePets === 'object' ? db.housePets : {};
  db.matches = Array.isArray(db.matches) ? db.matches : [];
  Object.keys(db.users).forEach(function (id) {
    const u = db.users[id];
    u.userId = u.userId || Number(id); u.gems = Number(u.gems) || 0; u.pets = u.pets && typeof u.pets === 'object' ? u.pets : {};
  });
  db.requests.forEach(function (r) { r.items = Array.isArray(r.items) ? r.items : []; r.gems = Number(r.gems) || 0; });
}
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); }
catch (e) {
  if (e.code !== 'ENOENT') { try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.broken-' + Date.now()); console.error('data.json could not be read; a copy was kept.'); } catch (x) {} }
}
normalizeDb();

async function remoteCmd(cmd) {
  const r = await fetch(REMOTE_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + REMOTE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok || j.error) throw new Error(j.error || 'the database answered ' + r.status);
  return j.result;
}
let saveTimer = null, remoteBusy = false, remoteDirty = false, remoteReady = !REMOTE;
async function pushRemote() {
  if (!REMOTE || !remoteReady || remoteBusy || !remoteDirty) return;
  remoteBusy = true; remoteDirty = false;
  let failed = false;
  try { await remoteCmd(['SET', REMOTE_KEY, JSON.stringify(db)]); }
  catch (e) { failed = true; remoteDirty = true; console.error('Could not save to the online database:', e.message); }
  remoteBusy = false;
  if (failed) setTimeout(pushRemote, 5000); else if (remoteDirty) pushRemote();
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    catch (e) { if (!REMOTE) console.error('Could not save data:', e.message); }
    if (REMOTE) { remoteDirty = true; pushRemote(); }
  }, REMOTE ? 1200 : 200);
}
async function loadRemote() {
  for (let i = 1; i <= 5; i++) {
    try {
      const v = await remoteCmd(['GET', REMOTE_KEY]);
      if (v) { db = Object.assign({ users: {}, requests: [], sessions: {} }, JSON.parse(v)); normalizeDb(); console.log('Loaded saved data from the online database.'); }
      else { console.log('The online database is empty, starting from the local data.'); remoteDirty = true; }
      remoteReady = true; pushRemote(); return;
    } catch (e) { console.error('Online database not reachable (try ' + i + '):', e.message); await new Promise((r) => setTimeout(r, 2000 * i)); }
  }
  console.error('Could not reach the online database. Stopping so saved data is never overwritten.'); process.exit(1);
}
let closing = false;
process.on('SIGTERM', async function () {
  if (closing) return; closing = true;
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) {}
  try { if (REMOTE && remoteReady) await remoteCmd(['SET', REMOTE_KEY, JSON.stringify(db)]); } catch (e) { console.error('Final save failed:', e.message); }
  process.exit(0);
});

/* ---------- small helpers ---------- */
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const nowIso = () => new Date().toISOString();
function ipOf(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
const hits = {};
function limited(key, max, windowMs) {
  const t = Date.now(), list = (hits[key] || []).filter((x) => t - x < windowMs);
  list.push(t); hits[key] = list; return list.length > max;
}
setInterval(function () { const t = Date.now(); Object.keys(hits).forEach((k) => { hits[k] = hits[k].filter((x) => t - x < 3600000); if (!hits[k].length) delete hits[k]; }); }, 600000);
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/* "1.5m", "250k", "2 b" or a plain number, in gems */
function parseGems(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
  const m = String(v).trim().toLowerCase().replace(/[, _]/g, '').match(/^(\d+(?:\.\d+)?)([kmbt]?)$/);
  if (!m) throw new HttpError(400, 'Enter gems as a number like 250000 or 250k, 1.5m, 2b.');
  const mult = { '': 1, k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[2]];
  return Math.floor(parseFloat(m[1]) * mult);
}
function cleanName(s) { return String(s || '').normalize('NFKC').replace(/[^\p{L}\p{N} '’.,:!&()+\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60); }
function cleanItems(raw) {
  const list = Array.isArray(raw) ? raw.slice(0, MAX_ITEMS * 2) : [], map = {};
  list.forEach(function (it) {
    const name = cleanName(typeof it === 'string' ? it : it && it.name);
    if (!name) return;
    const q = typeof it === 'string' ? 1 : Math.floor(Number(it && (it.quantity !== undefined ? it.quantity : it.qty)) || 1);
    const qty = Math.max(1, Math.min(MAX_QTY, q)), key = name.toLowerCase();
    if (map[key]) map[key].quantity = Math.min(MAX_QTY, map[key].quantity + qty); else map[key] = { name: name, quantity: qty };
  });
  const out = Object.keys(map).map((k) => map[k]);
  if (out.length > MAX_ITEMS) throw new HttpError(400, 'You can include up to ' + MAX_ITEMS + ' different pets in one request.');
  return out;
}
function userOf(id, username) {
  let u = db.users[id];
  if (!u) { u = db.users[id] = { userId: Number(id), username: username || 'Player', gems: 0, pets: {}, joined: nowIso() }; }
  return u;
}
function addPets(u, items, sign) {
  items.forEach(function (it) {
    const key = it.name.toLowerCase(), cur = u.pets[key] || { name: it.name, qty: 0 };
    cur.qty += sign * it.quantity;
    if (cur.qty > 0) u.pets[key] = cur; else delete u.pets[key];
  });
}
function lacks(u, items, gems) {
  const miss = [];
  items.forEach(function (it) { const have = (u.pets[it.name.toLowerCase()] || { qty: 0 }).qty; if (have < it.quantity) miss.push(it.name + ' (you have ' + have + ')'); });
  if (gems > u.gems) miss.push('gems (you have ' + u.gems.toLocaleString('en-US') + ')');
  return miss;
}
const petList = (u) => Object.keys(u.pets).map((k) => ({ name: u.pets[k].name, qty: u.pets[k].qty })).sort((a, b) => a.name.localeCompare(b.name));
const pubUser = (u) => ({ username: u.username, userId: u.userId, isAdmin: u.username.toLowerCase() === ADMIN_USERNAME });
const balanceOf = (u) => ({ gems: u.gems, pets: petList(u) });

/* ---------- Roblox ---------- */
async function roblox(url, opts) {
  let r;
  try { r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(9000) }, opts)); }
  catch (e) { throw new HttpError(502, 'Roblox did not answer. Try again in a moment.'); }
  if (r.status === 429) throw new HttpError(429, 'Roblox is busy right now. Wait a minute and try again.');
  if (r.status === 401 || r.status === 403) throw new HttpError(502, 'Roblox rejected the API key. Check ROBLOX_API_KEY on the server.');
  if (!r.ok) throw new HttpError(502, 'Roblox did not answer. Try again in a moment.');
  return r.json();
}
const WORDS = ['amber','bamboo','cobalt','daisy','ember','frost','galaxy','harbor','ivory','jungle','kiwi','lantern','maple','nebula','ocean','pebble','quartz','raven','sunset','timber','velvet','willow','xenon','yellow','zephyr','comet','drift','echo','feather','glimmer','honey','island','juniper','kite','lunar','meadow','nova','orchid','puzzle','ripple','silver','thunder','umber','violet','winter','yonder','acorn','breeze','canyon','doodle'];
function makeWords() { const out = []; while (out.length < 6) { const w = WORDS[crypto.randomInt(WORDS.length)]; if (out.indexOf(w) < 0) out.push(w); } return out; }
const challenges = new Map();
setInterval(function () { const t = Date.now(); challenges.forEach(function (c, k) { if (c.expires < t) challenges.delete(k); }); Object.keys(db.sessions).forEach(function (k) { if (db.sessions[k].exp < t) delete db.sessions[k]; }); }, 300000);

/* ---------- http ---------- */
function send(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, SECURITY, headers || {}));
  res.end(body);
}
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' };
function readBody(req) {
  return new Promise(function (resolve, reject) {
    if (req.method !== 'POST') return resolve({});
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Please use the website to send this.'));
    let s = '', over = false;
    req.on('data', function (c) { s += c; if (s.length > MAX_BODY) { over = true; req.destroy(); } });
    req.on('end', function () { if (over) return reject(new HttpError(413, 'That request is too big.')); try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(new HttpError(400, 'That request was not understood.')); } });
    req.on('error', function () { reject(new HttpError(400, 'That request was not understood.')); });
  });
}
function sessionUser(req) {
  const m = /(?:^|;\s*)pf_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = db.sessions[sha(m[1])];
  if (!s || s.exp < Date.now()) return null;
  const u = userOf(s.userId, s.username);
  const n = Date.now();
  if (!u.lastSeen || n - Date.parse(u.lastSeen) > 30 * 60000) { u.lastSeen = nowIso(); save(); }
  return u;
}
const publicRequest = (r) => ({ id: r.id, userId: r.userId, username: r.username, type: r.type, items: r.items, gems: r.gems, status: r.status, createdAt: r.createdAt, reviewedAt: r.reviewedAt || null, reviewedBy: r.reviewedBy || null });
const newId = () => crypto.randomBytes(5).toString('hex').toUpperCase();

const routes = [];
const route = (method, pattern, opts, fn) => routes.push({ method: method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '([^/]+)') + '$'), names: (pattern.match(/:(\w+)/g) || []).map((x) => x.slice(1)), opts: opts, fn: fn });

route('GET', '/api/config', {}, function () {
  const join = BOT_USER_ID && PS99_PLACE_ID ? 'roblox://experiences/start?placeId=' + PS99_PLACE_ID + '&userId=' + BOT_USER_ID : '';
  const profile = BOT_USER_ID ? 'https://www.roblox.com/users/' + BOT_USER_ID + '/profile' : 'https://www.roblox.com/search/users?keyword=' + encodeURIComponent(BOT_NAME);
  return { bot: BOT_NAME, botUrl: profile, joinUrl: join, gameUrl: PS99_PLACE_ID ? 'https://www.roblox.com/games/' + PS99_PLACE_ID : '' };
});

route('POST', '/api/auth/start', { ratekey: 'start', max: 12, window: 600000 }, async function (req, res, ctx) {
  const username = String(ctx.body.username || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new HttpError(400, 'Enter a valid Roblox username (3 to 20 letters, numbers or underscores).');
  const j = await roblox(ROBLOX_USERS + '/v1/usernames/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }) });
  const found = j.data && j.data[0];
  if (!found) throw new HttpError(404, 'We could not find that Roblox username. Check the spelling.');
  const words = makeWords(), id = crypto.randomBytes(32).toString('hex');
  challenges.set(id, { userId: found.id, username: found.name, words: words, expires: Date.now() + 600000, tries: 0 });
  return { challengeId: id, username: found.name, words: words, expiresInMinutes: 10 };
});

route('POST', '/api/auth/verify', { ratekey: 'verify', max: 30, window: 600000 }, async function (req, res, ctx) {
  const id = String(ctx.body.challengeId || ''), c = challenges.get(id);
  if (!c || c.expires < Date.now()) throw new HttpError(400, 'That verification ran out of time. Start again.');
  if (++c.tries > 15) { challenges.delete(id); throw new HttpError(429, 'Too many tries. Start again.'); }
  /* Roblox no longer returns other people's descriptions on the old address, so use Open Cloud when a key is set */
  const profile = ROBLOX_API_KEY
    ? await roblox(ROBLOX_CLOUD + '/cloud/v2/users/' + c.userId, { headers: { 'x-api-key': ROBLOX_API_KEY } })
    : await roblox(ROBLOX_USERS + '/v1/users/' + c.userId);
  const desc = String((ROBLOX_API_KEY ? profile.about : profile.description) || '').toLowerCase();
  const missing = c.words.filter((w) => !new RegExp('(^|[^a-z])' + w + '([^a-z]|$)').test(desc));
  if (!desc) throw new HttpError(400, ROBLOX_API_KEY ? 'Roblox shows an empty description for ' + c.username + '. Check you edited that account and pressed Save.' : 'Roblox is not sharing your description. The site owner needs to add ROBLOX_API_KEY on the server.');
  if (missing.length) throw new HttpError(400, 'Missing from your description: ' + missing.join(', ') + '.');
  challenges.delete(id);
  const u = userOf(c.userId, c.username);
  u.username = c.username; u.lastSeen = nowIso();
  const sid = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(sid)] = { userId: c.userId, username: c.username, exp: Date.now() + SESSION_DAYS * 86400000 };
  save();
  ctx.cookie = 'pf_session=' + sid + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + SESSION_DAYS * 86400 + (isHttps(req) ? '; Secure' : '');
  return { user: pubUser(u), balance: balanceOf(u) };
});

route('POST', '/api/logout', {}, function (req, res, ctx) {
  const m = /(?:^|;\s*)pf_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (m) { delete db.sessions[sha(m[1])]; save(); }
  ctx.cookie = 'pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
  return { ok: true };
});

route('GET', '/api/me', { auth: true }, function (req, res, ctx) { return { user: pubUser(ctx.user), balance: balanceOf(ctx.user), bot: BOT_NAME }; });

route('GET', '/api/requests', { auth: true }, function (req, res, ctx) {
  const all = ctx.query.get('all') === '1';
  if (all && !pubUser(ctx.user).isAdmin) throw new HttpError(403, 'Admin access only.');
  const status = ctx.query.get('status');
  let list = db.requests.filter((r) => (all ? true : r.userId === ctx.user.userId) && (!status || r.status === status));
  list = list.slice().sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1)).slice(0, all ? 300 : 100);
  return { requests: list.map(publicRequest) };
});

route('POST', '/api/requests', { auth: true, ratekey: 'req', max: 20, window: 3600000, byUser: true }, function (req, res, ctx) {
  const u = ctx.user, b = ctx.body, type = String(b.type || '');
  if (type !== 'deposit' && type !== 'withdraw') throw new HttpError(400, 'Pick deposit or withdraw.');
  const items = cleanItems(b.items), gems = Math.min(MAX_GEMS, parseGems(b.gems));
  if (!items.length && !gems) throw new HttpError(400, 'Add at least one pet or an amount of gems.');
  if (db.requests.filter((r) => r.userId === u.userId && r.status === 'pending').length >= MAX_PENDING) throw new HttpError(400, 'You already have ' + MAX_PENDING + ' requests waiting. Wait for the admin or cancel one.');
  if (type === 'withdraw') {
    const miss = lacks(u, items, gems);
    if (miss.length) throw new HttpError(400, 'You do not have enough: ' + miss.join(', ') + '.');
    addPets(u, items, -1); u.gems -= gems;            /* held for this withdrawal until it is reviewed */
  }
  const r = { id: newId(), userId: u.userId, username: u.username, type: type, items: items, gems: gems, status: 'pending', createdAt: nowIso() };
  db.requests.unshift(r); save();
  return { request: publicRequest(r), balance: balanceOf(u), nextStep: type === 'deposit' ? 'Find ' + BOT_NAME + ' on Roblox and join it in Pet Simulator 99, then trade it exactly what you listed. The admin confirms it and it appears in My Items.' : 'The admin will send it to you in Pet Simulator 99 and then confirm.' };
});

route('POST', '/api/requests/:id/cancel', { auth: true }, function (req, res, ctx) {
  const r = db.requests.find((x) => x.id === ctx.params.id && x.userId === ctx.user.userId);
  if (!r) throw new HttpError(404, 'We could not find that request.');
  if (r.status !== 'pending') throw new HttpError(400, 'That request was already reviewed.');
  if (r.type === 'withdraw') { addPets(ctx.user, r.items, 1); ctx.user.gems += r.gems; }
  r.status = 'cancelled'; r.reviewedAt = nowIso(); r.reviewedBy = ctx.user.username; save();
  return { request: publicRequest(r), balance: balanceOf(ctx.user) };
});

route('POST', '/api/admin/requests/:id', { auth: true, admin: true }, function (req, res, ctx) {
  const r = db.requests.find((x) => x.id === ctx.params.id);
  if (!r) throw new HttpError(404, 'Request not found.');
  const action = String(ctx.body.action || '');
  if (action !== 'approve' && action !== 'decline') throw new HttpError(400, 'Invalid action.');
  if (r.status !== 'pending') throw new HttpError(400, 'That request was already reviewed.');
  const owner = userOf(r.userId, r.username);
  if (action === 'approve') { if (r.type === 'deposit') { addPets(owner, r.items, 1); owner.gems += r.gems; } r.status = 'approved'; }
  else { if (r.type === 'withdraw') { addPets(owner, r.items, 1); owner.gems += r.gems; } r.status = 'declined'; }
  r.reviewedAt = nowIso(); r.reviewedBy = ctx.user.username; save();
  return { request: publicRequest(r) };
});

route('GET', '/api/admin/users', { auth: true, admin: true }, function () {
  const pending = {};
  db.requests.forEach(function (r) { if (r.status === 'pending') pending[r.userId] = (pending[r.userId] || 0) + 1; });
  const users = Object.keys(db.users).map(function (k) { const u = db.users[k]; return { userId: u.userId, username: u.username, joined: u.joined || null, lastSeen: u.lastSeen || null, gems: u.gems, pets: petList(u), pending: pending[u.userId] || 0 }; });
  users.sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
  return { users: users };
});

route('POST', '/api/admin/adjust', { auth: true, admin: true }, function (req, res, ctx) {
  const target = db.users[String(ctx.body.userId)];
  if (!target) throw new HttpError(404, 'That player has not logged in yet.');
  const items = cleanItems(ctx.body.items);
  let gems = 0;
  const raw = ctx.body.gems;
  if (raw !== undefined && raw !== '' && raw !== null) { const neg = /^\s*-/.test(String(raw)); gems = (neg ? -1 : 1) * Math.min(MAX_GEMS, parseGems(String(raw).replace(/^\s*-/, ''))); }
  const sign = ctx.body.mode === 'remove' ? -1 : 1;
  if (!items.length && !gems) throw new HttpError(400, 'Add pets or an amount of gems.');
  if (sign < 0) { const miss = lacks(target, items, Math.max(0, Math.abs(gems))); if (miss.length) throw new HttpError(400, target.username + ' does not have enough: ' + miss.join(', ') + '.'); }
  addPets(target, items, sign); target.gems += sign * Math.abs(gems);
  if (target.gems < 0) target.gems = 0;
  save();
  return { ok: true, balance: balanceOf(target) };
});


/* ---------- coin flip games (site inventory only; no Roblox trade occurs) ---------- */
async function ensurePetCatalog() {
  if (Date.now() - valueCache.at > 3600000 || !valueCache.list.length) {
    valueJob = valueJob || buildValues().finally(function () { valueJob = null; });
    try { await valueJob; }
    catch (e) { if (!valueCache.list.length) throw new HttpError(502, 'Pet values are unavailable right now. Try again soon.'); }
  }
}
function catalogPet(name) {
  return valueCache.list.find((p) => p.name.toLowerCase() === String(name).toLowerCase());
}
function itemsValue(items) {
  return items.reduce(function (sum, it) {
    const p = catalogPet(it.name);
    const value = Number(p && p.normal) || 0;
    if (!p || value <= 0) throw new HttpError(400, 'A value is missing for ' + it.name + '. Remove it from your wager or try again later.');
    return sum + value * it.quantity;
  }, 0);
}
function closeValues(a, b) { return a > 0 && b > 0 && Math.abs(a - b) / Math.max(a, b) <= 0.10; }
function publicMatch(m) {
  return { id:m.id, mode:m.mode, status:m.status, creator:m.creator, creatorSide:m.creatorSide,
    creatorItems:m.creatorItems, creatorValue:m.creatorValue, opponent:m.opponent||null,
    opponentItems:m.opponentItems||[], opponentValue:m.opponentValue||0, winner:m.winner||null, createdAt:m.createdAt };
}
function addHouseItems(items) {
  items.forEach(function (it) {
    const p = catalogPet(it.name), key = it.name.toLowerCase();
    const old = db.housePets[key] || { name: it.name, qty: 0, value: Number(p && p.normal) || 0, image: p && p.image || '' };
    old.qty += it.quantity; old.value = Number(p && p.normal) || old.value || 0; old.image = p && p.image || old.image || '';
    db.housePets[key] = old;
  });
}
function selectHouseWager(target) {
  const stock = Object.values(db.housePets).filter(p => p.qty > 0 && Number(p.value) > 0)
    .sort((a,b) => b.value-a.value);
  let remaining = target, chosen = [], total = 0;
  for (const p of stock) {
    const take = Math.min(p.qty, Math.floor((remaining + 0.000001) / p.value));
    if (take > 0) { chosen.push({name:p.name,quantity:take}); total += take*p.value; remaining = target-total; }
  }
  if (!closeValues(target, total)) {
    let best = null;
    for (const p of stock) {
      const qty = Math.max(1, Math.min(p.qty, Math.round(target/p.value)));
      const v = qty*p.value;
      if (!best || Math.abs(target-v) < Math.abs(target-best.value)) best={items:[{name:p.name,quantity:qty}],value:v};
    }
    if (best && closeValues(target,best.value)) { chosen=best.items; total=best.value; }
  }
  if (!closeValues(target,total)) throw new HttpError(400, 'The house does not currently have pets close enough in value to your wager (within 10%). Try a different wager.');
  return {items:chosen,value:total};
}
route('GET','/api/games/state',{auth:true},async function(req,res,ctx){
 await ensurePetCatalog();
 const open=db.matches.filter(m=>m.status==='waiting'&&m.mode==='coinflip'&&m.creatorId!==ctx.user.userId).map(publicMatch);
 return {house:Object.values(db.housePets).filter(p=>p.qty>0).map(p=>({name:p.name,qty:p.qty,value:p.value||0,image:p.image||''})), open,
   mine:db.matches.filter(m=>m.creatorId===ctx.user.userId&&m.status==='waiting').map(publicMatch), balance:balanceOf(ctx.user)};
});
route('POST','/api/games/house',{auth:true,ratekey:'coin-house',max:20,window:60000,byUser:true},async function(req,res,ctx){
 await ensurePetCatalog();
 const items=cleanItems(ctx.body.items), side=String(ctx.body.side||'').toLowerCase();
 if (!['heads','tails'].includes(side)) throw new HttpError(400,'Choose heads or tails.');
 if (!items.length) throw new HttpError(400,'Choose pets to wager.');
 const miss=lacks(ctx.user,items,0); if(miss.length) throw new HttpError(400,'You do not have enough: '+miss.join(', ')+'.');
 const playerValue=itemsValue(items), house=selectHouseWager(playerValue);
 // House advantage: player wins 48% of house flips; house wins 52%.
 // The displayed face still agrees with the winner's selected side.
 const won=crypto.randomInt(100)<48;
 const flip=won?side:(side==='heads'?'tails':'heads');
 addPets(ctx.user,items,-1);
 if(won){
   house.items.forEach(it=>{const k=it.name.toLowerCase(),p=db.housePets[k];p.qty-=it.quantity;if(p.qty<=0)delete db.housePets[k];});
   addPets(ctx.user,house.items,1);
 } else addHouseItems(items);
 save();
 return {won,side,flip,playerItems:items,playerValue,houseItems:house.items,houseValue:house.value,balance:balanceOf(ctx.user),
   message:won?'Heads up — you won the coin flip!':'The house won the coin flip. Your wager was added to the house.'};
});
route('POST','/api/games/queue',{auth:true,ratekey:'coin-queue',max:10,window:60000,byUser:true},async function(req,res,ctx){
 await ensurePetCatalog();
 const items=cleanItems(ctx.body.items),side=String(ctx.body.side||'').toLowerCase();
 if(!['heads','tails'].includes(side))throw new HttpError(400,'Choose heads or tails.');
 if(!items.length)throw new HttpError(400,'Choose pets to wager.');
 const miss=lacks(ctx.user,items,0);if(miss.length)throw new HttpError(400,'You do not have enough: '+miss.join(', ')+'.');
 const value=itemsValue(items);
 if(db.matches.some(m=>m.status==='waiting'&&m.creatorId===ctx.user.userId))throw new HttpError(400,'You already have a coin flip waiting.');
 addPets(ctx.user,items,-1);
 const m={id:newId(),mode:'coinflip',status:'waiting',creatorId:ctx.user.userId,creator:ctx.user.username,creatorSide:side,creatorItems:items,creatorValue:value,opponentItems:[],createdAt:nowIso()};
 db.matches.unshift(m);save();return {match:publicMatch(m),balance:balanceOf(ctx.user)};
});
route('POST','/api/games/join/:id',{auth:true,ratekey:'coin-join',max:15,window:60000,byUser:true},async function(req,res,ctx){
 await ensurePetCatalog();
 const m=db.matches.find(x=>x.id===ctx.params.id&&x.status==='waiting'&&x.mode==='coinflip');
 if(!m)throw new HttpError(404,'That coin flip is no longer available.');
 if(m.creatorId===ctx.user.userId)throw new HttpError(400,'You cannot join your own coin flip.');
 const items=cleanItems(ctx.body.items);if(!items.length)throw new HttpError(400,'Choose pets to wager.');
 const miss=lacks(ctx.user,items,0);if(miss.length)throw new HttpError(400,'You do not have enough: '+miss.join(', ')+'.');
 const value=itemsValue(items);
 if(!closeValues(m.creatorValue,value))throw new HttpError(400,'Wagers must be within 10% of each other. Their value is '+m.creatorValue.toLocaleString()+' gems; your wager is '+value.toLocaleString()+' gems.');
 addPets(ctx.user,items,-1);m.opponentId=ctx.user.userId;m.opponent=ctx.user.username;m.opponentItems=items;m.opponentValue=value;
 const flip=crypto.randomInt(2)?'heads':'tails',creatorWon=flip===m.creatorSide,winnerId=creatorWon?m.creatorId:m.opponentId;
 const winner=db.users[String(winnerId)],all=m.creatorItems.concat(m.opponentItems);
 addPets(winner,all,1);m.status='completed';m.winner=winner.username;m.flip=flip;m.completedAt=nowIso();save();
 return {winner:m.winner,flip,creatorSide:m.creatorSide,opponentSide:m.creatorSide==='heads'?'tails':'heads',creatorValue:m.creatorValue,opponentValue:value,
   creatorItems:m.creatorItems,opponentItems:items,balance:balanceOf(ctx.user),result:winnerId===ctx.user.userId?'You won the coin flip!':'You lost the coin flip.'};
});
route('POST','/api/games/cancel/:id',{auth:true},function(req,res,ctx){const m=db.matches.find(x=>x.id===ctx.params.id&&x.status==='waiting'&&x.creatorId===ctx.user.userId);if(!m)throw new HttpError(404,'Waiting coin flip not found.');addPets(ctx.user,m.creatorItems,1);m.status='cancelled';save();return {balance:balanceOf(ctx.user)};});
route('GET','/api/pets',{},async function(req,res,ctx){
  if(Date.now()-valueCache.at>3600000){valueJob=valueJob||buildValues().finally(function(){valueJob=null;});try{await valueJob;}catch(e){console.error('Pet catalog:',e.message);if(!valueCache.list.length)throw new HttpError(502,'Pet catalog is unavailable right now. Try again soon.');}}
  return {total:valueCache.list.length,imageBase:BIG_API+'/image/',pets:valueCache.list};
});
route('POST','/api/admin/house',{auth:true,admin:true},async function(req,res,ctx){
  if(Date.now()-valueCache.at>3600000){valueJob=valueJob||buildValues().finally(function(){valueJob=null;});try{await valueJob;}catch(e){throw new HttpError(502,'Pet catalog is unavailable. Try again soon.');}}
  const name=cleanName(ctx.body.name),qty=Math.max(1,Math.min(999,Math.floor(Number(ctx.body.qty)||1)));
  const pet=valueCache.list.find(x=>x.name.toLowerCase()===name.toLowerCase());
  if(!pet)throw new HttpError(400,'Choose a pet from the PetFlip pet list.');
  const k=pet.name.toLowerCase(),old=db.housePets[k]||{name:pet.name,qty:0};
  old.name=pet.name;old.qty=Math.min(999999,old.qty+qty);old.value=pet.normal||0;old.image=pet.image||'';
  db.housePets[k]=old;save();return {house:Object.values(db.housePets)};
});
route('POST','/api/admin/house/remove',{auth:true,admin:true},function(req,res,ctx){const k=cleanName(ctx.body.name).toLowerCase();if(!db.housePets[k])throw new HttpError(404,'Pet not found in house inventory.');delete db.housePets[k];save();return {house:Object.values(db.housePets)};});

/* ---------- value list (BIG Games public data) ---------- */
let valueCache = { at: 0, list: [] }, valueJob = null;
async function bigData(p) {
  const r = await fetch(BIG_API + p, { signal: AbortSignal.timeout(20000) });
  const j = await r.json();
  if (!r.ok || !Array.isArray(j.data)) throw new Error('bad answer ' + r.status);
  return j.data;
}
async function buildValues() {
  const [pets, rap] = await Promise.all([bigData('/api/collection/Pets'), bigData('/api/rap')]);
  const prices = {};
  rap.forEach(function (x) {
    const c = x.configData || {};
    if (x.category !== 'Pet' || c.sh) return;
    (prices[c.id] = prices[c.id] || {})[c.pt || 0] = x.value;
  });
  const list = pets.map(function (p) {
    const c = p.configData || {}, v = prices[c.name] || prices[p.configName] || {};
    return { name: c.name || p.configName, image: String(c.thumbnail || '').replace(/\D/g, ''), normal: v[0] || 0, golden: v[1] || 0, rainbow: v[2] || 0 };
  }).sort((a, b) => b.normal - a.normal || a.name.localeCompare(b.name));
  valueCache = { at: Date.now(), list: list };
}
route('GET', '/api/values', { ratekey: 'values', max: 300, window: 600000 }, async function (req, res, ctx) {
  if (Date.now() - valueCache.at > 3600000) {
    valueJob = valueJob || buildValues().finally(function () { valueJob = null; });
    try { await valueJob; }
    catch (e) { console.error('Value list:', e.message); if (!valueCache.list.length) throw new HttpError(502, 'The value list is not available right now. Try again soon.'); }
  }
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const found = valueCache.list.filter((p) => !q || p.name.toLowerCase().includes(q));
  return { total: found.length, imageBase: BIG_API + '/image/', pets: found.slice(0, 60) };
});

/* ---------- pages ---------- */
function pageFile() { return ['petflip-index.html', 'index.html', path.join('public', 'index.html')].map((f) => path.join(__dirname, f)).find((f) => fs.existsSync(f)); }
const PAGE = pageFile();

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  if (p === '/healthz') return send(res, 200, { ok: true });
  if (p.startsWith('/api/')) {
    const r = routes.find((x) => x.method === req.method && x.re.test(p));
    if (!r) return send(res, p === '/api/' || routes.some((x) => x.re.test(p)) ? 405 : 404, { error: 'That does not exist.' });
    const m = r.re.exec(p), params = {};
    r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); });
    const ctx = { params: params, query: url.searchParams, body: {}, user: null, cookie: null };
    if (r.opts.ratekey && limited(r.opts.ratekey + ':' + ipOf(req), r.opts.max, r.opts.window)) throw new HttpError(429, 'Too many tries. Please wait a few minutes.');
    if (r.opts.auth) {
      ctx.user = sessionUser(req);
      if (!ctx.user) throw new HttpError(401, 'Please log in with Roblox first.');
      if (r.opts.admin && !pubUser(ctx.user).isAdmin) throw new HttpError(403, 'Admin access only.');
      if (r.opts.byUser && limited(r.opts.ratekey + ':u' + ctx.user.userId, r.opts.max, r.opts.window)) throw new HttpError(429, 'Too many requests. Please wait a bit.');
    }
    ctx.body = await readBody(req);
    const out = await r.fn(req, res, ctx);
    return send(res, 200, out, ctx.cookie ? { 'Set-Cookie': ctx.cookie } : {});
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'That does not exist.' });
  if (!PAGE) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('petflip-index.html was not found next to this file.'); }
  res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, SECURITY));
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(PAGE).pipe(res);
}

async function boot() {
  if (REMOTE) await loadRemote();
  http.createServer(function (req, res) {
    handle(req, res).catch(function (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e); send(res, 500, { error: 'Something went wrong on our side. Try again.' });
    });
  }).listen(PORT, function () {
    console.log('PetFlip is running. Open http://localhost:' + PORT);
    console.log(PAGE ? 'Serving page: ' + path.relative(__dirname, PAGE) : 'Warning: index.html not found.');
    console.log('Admin: ' + ADMIN_USERNAME + ' | Bot: ' + BOT_NAME + ' | Saving ' + (REMOTE ? 'to the online database' : 'to a local file (lost on restart on free hosts)'));
  });
}
boot();
