/* StudyMate accounts API — Cloudflare Worker + D1. Static files are served by the
   platform itself; only /api/* reaches this file.

   Student (header  Authorization: Device <id>.<secret>  unless noted)
     POST   /api/register            public/device  register, or update the profile
     POST   /api/recover             public         re-link a new device with a redeemed code
     GET    /api/config              public         trial end, price text, contact links
     GET    /api/me                  device         profile, subscription status, announcements
     POST   /api/redeem              device         activate a subscription code
     GET    /api/messages            device         the thread with the owner (marks it read)
     POST   /api/messages            device         send a message
     DELETE /api/me                  device         delete the account and everything held
     GET    /api/backup              device         metadata of the cloud backup
     PUT    /api/backup/:v/:i        device         upload one part   (subscribers and trial)
     POST   /api/backup/:v/commit    device         make an uploaded version current
     GET    /api/backup/:v/:i        device         download one part

   Owner (header  Authorization: Bearer <ADMIN_KEY>) — everything under /api/admin/
   ADMIN_KEY is a Worker secret set in the Cloudflare dashboard; it is never in the repo. */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     phone TEXT NOT NULL UNIQUE,
     university TEXT, college TEXT, major TEXT, level TEXT,
     lang TEXT,
     product TEXT NOT NULL DEFAULT 'studymate',
     consent_at TEXT, consent_version TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS subs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id INTEGER NOT NULL,
     plan TEXT NOT NULL,
     source TEXT NOT NULL,
     starts_at TEXT NOT NULL,
     ends_at TEXT NOT NULL,
     code_id INTEGER,
     note TEXT,
     revoked_at TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS subs_user ON subs(user_id)`,
  `CREATE TABLE IF NOT EXISTS codes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     code TEXT NOT NULL UNIQUE,
     plan TEXT NOT NULL,
     days INTEGER NOT NULL,
     note TEXT,
     valid_until TEXT,
     used_by INTEGER,
     used_at TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id INTEGER NOT NULL,
     from_admin INTEGER NOT NULL DEFAULT 0,
     body TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'support',
     ref TEXT,
     created_at TEXT NOT NULL,
     read_at TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS messages_user ON messages(user_id)`,
  `CREATE TABLE IF NOT EXISTS announcements (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     audience TEXT NOT NULL DEFAULT 'all',
     created_at TEXT NOT NULL,
     expires_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS backups (
     user_id INTEGER PRIMARY KEY,
     version TEXT NOT NULL,
     parts INTEGER NOT NULL,
     bytes INTEGER NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS backup_parts (
     user_id INTEGER NOT NULL,
     version TEXT NOT NULL,
     idx INTEGER NOT NULL,
     data TEXT NOT NULL,
     PRIMARY KEY (user_id, version, idx)
   )`,
  `CREATE TABLE IF NOT EXISTS attempts (user_id INTEGER NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS attempts_user ON attempts(user_id, kind)`
];

/* Columns added after the first release. CREATE TABLE IF NOT EXISTS never alters an
   existing table, so these are added one by one when they are missing. */
const ADDED_COLUMNS = [
  ["users", "token_hash", "TEXT"],
  ["users", "last_seen", "TEXT"]
];

let ready = null;
function init(env){
  if(!ready){
    ready = (async ()=>{
      await env.DB.batch(SCHEMA.map(sql => env.DB.prepare(sql)));
      for(const [table, col, type] of ADDED_COLUMNS){
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        if(!results.some(r => r.name === col)) await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
      await env.DB.prepare(`DELETE FROM attempts WHERE at < ?1`).bind(new Date(Date.now() - 2 * 86400000).toISOString()).run();
    })().catch(e => { ready = null; throw e; });
  }
  return ready;
}

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);

const DAY = 86400000;
const FOREVER = "2099-12-31T00:00:00.000Z";
const nowIso = () => new Date().toISOString();
const addDays = (iso, days) => new Date(new Date(iso).getTime() + days * DAY).toISOString();

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
/* Message bodies keep their line breaks. */
const cleanText = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);

/* Arabic-Indic digits to Latin, then a Saudi mobile written locally (05xxxxxxxx or 5xxxxxxxx)
   becomes +9665xxxxxxxx. Anything else must look like an international number. */
function normalizePhone(raw){
  let p = String(raw || "").trim()
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[\s\-().]/g, "");
  if(p.startsWith("00")) p = "+" + p.slice(2);
  if(/^05\d{8}$/.test(p)) p = "+966" + p.slice(1);
  else if(/^5\d{8}$/.test(p)) p = "+966" + p;
  return /^\+?\d{9,15}$/.test(p) ? p : "";
}

/* ---------- secrets ---------- */
function sameString(a, b){
  if(a.length !== b.length) return false;
  let diff = 0;
  for(let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function sha256(text){ return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))); }
function randomHex(bytes){ return hex(crypto.getRandomValues(new Uint8Array(bytes))); }

/* No 0/O, 1/I/L: a code is read aloud and typed by hand. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function makeCode(){
  let out = "";
  while(out.length < 12){
    const b = crypto.getRandomValues(new Uint8Array(1))[0];
    if(b < 248) out += CODE_ALPHABET[b % 31];      // 248 = 31 * 8, so no modulo bias
  }
  return out.slice(0, 4) + "-" + out.slice(4, 8) + "-" + out.slice(8);
}
const normalizeCode = (raw) => String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^(.{4})(.{4})(.{4})$/, "$1-$2-$3");

/* ---------- auth ---------- */
function adminAuth(request, env){
  const key = env.ADMIN_KEY;
  if(!key) return null;                       // not configured
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return sameString(given, key);
}
async function deviceUser(request, env){
  const m = (request.headers.get("Authorization") || "").match(/^Device\s+(\d+)\.([0-9a-f]{64})$/i);
  if(!m) return null;
  const user = await q(env, "SELECT * FROM users WHERE id = ?1", Number(m[1])).first();
  if(!user || !user.token_hash) return null;
  return sameString(user.token_hash, await sha256(m[2].toLowerCase())) ? user : null;
}
async function issueToken(env, userId){
  const secret = randomHex(32);
  await q(env, "UPDATE users SET token_hash = ?1 WHERE id = ?2", await sha256(secret), userId).run();
  return userId + "." + secret;
}
/* Counts and records an attempt. True means the caller has gone over the limit. */
async function tooMany(env, userId, kind, max, windowMs){
  const since = new Date(Date.now() - windowMs).toISOString();
  const row = await q(env, "SELECT COUNT(*) AS n FROM attempts WHERE user_id = ?1 AND kind = ?2 AND at > ?3", userId, kind, since).first();
  if(row.n >= max) return true;
  await q(env, "INSERT INTO attempts (user_id, kind, at) VALUES (?1, ?2, ?3)", userId, kind, nowIso()).run();
  return false;
}

/* ---------- settings and status ---------- */
const SETTING_KEYS = ["trial_ends_at", "price_text", "how_to_pay", "whatsapp", "telegram", "email"];
async function getSettings(env){
  const { results } = await env.DB.prepare("SELECT k, v FROM settings").all();
  const out = {};
  SETTING_KEYS.forEach(k => { out[k] = ""; });
  results.forEach(r => { if(SETTING_KEYS.includes(r.k)) out[r.k] = r.v; });
  return out;
}
/* active subscription  >  free trial  >  expired / none */
async function statusFor(env, userId, settings){
  const now = nowIso();
  const sub = await q(env,
    `SELECT plan, source, starts_at, ends_at FROM subs
     WHERE user_id = ?1 AND revoked_at IS NULL AND starts_at <= ?2 AND ends_at > ?2 ORDER BY ends_at DESC LIMIT 1`, userId, now).first();
  if(sub){
    /* A renewal starts where the running one ends, so the visible end date is the end of the chain. */
    const chain = await q(env, "SELECT MAX(ends_at) AS e FROM subs WHERE user_id = ?1 AND revoked_at IS NULL", userId).first();
    return { state: "active", plan: sub.plan, source: sub.source, endsAt: chain && chain.e ? chain.e : sub.ends_at };
  }
  const trial = settings.trial_ends_at;
  if(trial && trial > now) return { state: "trial", endsAt: trial };
  const last = await q(env, "SELECT ends_at FROM subs WHERE user_id = ?1 AND revoked_at IS NULL ORDER BY ends_at DESC LIMIT 1", userId).first();
  return last ? { state: "expired", endsAt: last.ends_at } : { state: "none" };
}
const publicConfig = (s) => ({
  trialEndsAt: s.trial_ends_at, priceText: s.price_text, howToPay: s.how_to_pay,
  whatsapp: s.whatsapp, telegram: s.telegram, email: s.email
});
async function announcementsFor(env, state){
  const now = nowIso();
  const { results } = await env.DB.prepare(
    `SELECT id, title, body, audience, created_at FROM announcements
     WHERE expires_at IS NULL OR expires_at > ?1 ORDER BY id DESC LIMIT 20`).bind(now).all();
  const mine = { active: ["all", "active"], trial: ["all", "trial"], expired: ["all", "inactive"], none: ["all", "inactive"] }[state] || ["all"];
  return results.filter(a => mine.includes(a.audience)).slice(0, 5).map(a => ({ id: a.id, title: a.title, body: a.body, at: a.created_at }));
}

/* ---------- student endpoints ---------- */
async function readBody(request, max){
  const text = await request.text();
  if(text.length > max) return { error: json({ error: "too_large" }, 413) };
  try{ return { body: JSON.parse(text || "{}") }; }catch(e){ return { error: json({ error: "bad_json" }, 400) }; }
}

async function register(request, env){
  const r = await readBody(request, 4000);
  if(r.error) return r.error;
  const b = r.body;
  const name = clean(b.name, 80);
  const phone = normalizePhone(b.phone);
  if(!name) return json({ error: "name_required" }, 400);
  if(!phone) return json({ error: "phone_invalid" }, 400);
  if(b.consent !== true) return json({ error: "consent_required" }, 400);

  const now = nowIso();
  const fields = [
    clean(b.university, 120), clean(b.college, 120), clean(b.major, 120), clean(b.level, 60),
    clean(b.lang, 8), clean(b.product, 40) || "studymate"
  ];
  const existing = await q(env, "SELECT * FROM users WHERE phone = ?1", phone).first();
  const settings = await getSettings(env);

  if(!existing){
    const res = await q(env,
      `INSERT INTO users (name, phone, university, college, major, level, lang, product, consent_at, consent_version, created_at, updated_at, last_seen)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?11)`,
      name, phone, ...fields, clean(b.consentAt, 40) || now, clean(b.consentVersion, 20) || "1", now).run();
    const id = res.meta.last_row_id;
    return json({ ok: true, token: await issueToken(env, id), status: await statusFor(env, id, settings) });
  }

  /* The phone is already registered. The same device may update its own profile. A different
     device may take the record over only when there is nothing at stake on it: no subscription
     and no conversation. Otherwise it must prove ownership with a redeemed code (/api/recover)
     or ask the owner to unlink the old device. */
  const mine = await deviceUser(request, env);
  let token;
  if(!(mine && mine.id === existing.id)){
    const subs = await q(env, "SELECT COUNT(*) AS n FROM subs WHERE user_id = ?1", existing.id).first();
    const msgs = await q(env, "SELECT COUNT(*) AS n FROM messages WHERE user_id = ?1", existing.id).first();
    const bak = await q(env, "SELECT COUNT(*) AS n FROM backups WHERE user_id = ?1", existing.id).first();
    if(existing.token_hash && (subs.n || msgs.n || bak.n)) return json({ error: "phone_registered", recover: true }, 409);
    token = await issueToken(env, existing.id);
  }
  await q(env,
    `UPDATE users SET name = ?1, university = ?2, college = ?3, major = ?4, level = ?5, lang = ?6, updated_at = ?7, last_seen = ?7 WHERE id = ?8`,
    name, fields[0], fields[1], fields[2], fields[3], fields[4], now, existing.id).run();
  const out = { ok: true, status: await statusFor(env, existing.id, settings) };
  if(token) out.token = token;
  return json(out);
}

async function recover(request, env){
  const r = await readBody(request, 1000);
  if(r.error) return r.error;
  const phone = normalizePhone(r.body.phone);
  const code = normalizeCode(r.body.code);
  const user = phone ? await q(env, "SELECT id FROM users WHERE phone = ?1", phone).first() : null;
  if(user && await tooMany(env, user.id, "recover", 6, 3600000)) return json({ error: "too_many" }, 429);
  const row = user ? await q(env, "SELECT id FROM codes WHERE code = ?1 AND used_by = ?2", code, user.id).first() : null;
  if(!row) return json({ error: "invalid" }, 400);           // the same answer for every failure
  return json({ ok: true, token: await issueToken(env, user.id) });
}

async function me(request, env, user){
  const settings = await getSettings(env);
  const status = await statusFor(env, user.id, settings);
  const unread = await q(env, "SELECT COUNT(*) AS n FROM messages WHERE user_id = ?1 AND from_admin = 1 AND read_at IS NULL", user.id).first();
  await q(env, "UPDATE users SET last_seen = ?1 WHERE id = ?2", nowIso(), user.id).run();
  return json({
    user: { id: user.id, name: user.name, phone: user.phone },
    status, config: publicConfig(settings),
    unread: unread.n, announcements: await announcementsFor(env, status.state)
  });
}

async function redeem(request, env, user){
  const r = await readBody(request, 500);
  if(r.error) return r.error;
  if(await tooMany(env, user.id, "redeem", 10, 3600000)) return json({ error: "too_many" }, 429);
  const code = normalizeCode(r.body.code);
  const row = code ? await q(env, "SELECT * FROM codes WHERE code = ?1", code).first() : null;
  const now = nowIso();
  if(!row) return json({ error: "invalid" }, 400);
  if(row.used_by) return json({ error: "used" }, 400);
  if(row.valid_until && row.valid_until < now) return json({ error: "expired" }, 400);
  const claim = await q(env, "UPDATE codes SET used_by = ?1, used_at = ?2 WHERE id = ?3 AND used_by IS NULL", user.id, now, row.id).run();
  if(!claim.meta.changes) return json({ error: "used" }, 400);

  /* A second code extends the first instead of overlapping it. */
  const cur = await q(env, "SELECT MAX(ends_at) AS e FROM subs WHERE user_id = ?1 AND revoked_at IS NULL", user.id).first();
  const starts = cur && cur.e && cur.e > now ? cur.e : now;
  await q(env,
    `INSERT INTO subs (user_id, plan, source, starts_at, ends_at, code_id, created_at) VALUES (?1, ?2, 'code', ?3, ?4, ?5, ?6)`,
    user.id, row.plan, starts, addDays(starts, row.days), row.id, now).run();
  return json({ ok: true, status: await statusFor(env, user.id, await getSettings(env)) });
}

async function listMessages(env, user){
  const { results } = await env.DB.prepare(
    "SELECT id, from_admin AS fromAdmin, body, kind, created_at AS at FROM messages WHERE user_id = ?1 ORDER BY id ASC LIMIT 300").bind(user.id).all();
  await q(env, "UPDATE messages SET read_at = ?1 WHERE user_id = ?2 AND from_admin = 1 AND read_at IS NULL", nowIso(), user.id).run();
  return json({ messages: results });
}
async function sendMessage(request, env, user){
  const r = await readBody(request, 4000);
  if(r.error) return r.error;
  const body = cleanText(r.body.body, 1000);
  if(!body) return json({ error: "empty" }, 400);
  const kind = r.body.kind === "content" ? "content" : "support";
  if(await tooMany(env, user.id, "message", 30, DAY)) return json({ error: "too_many" }, 429);
  const res = await q(env, "INSERT INTO messages (user_id, from_admin, body, kind, ref, created_at) VALUES (?1, 0, ?2, ?3, ?4, ?5)",
    user.id, body, kind, clean(r.body.ref, 160), nowIso()).run();
  return json({ ok: true, id: res.meta.last_row_id });
}

async function wipeUser(env, id){
  await env.DB.batch([
    q(env, "DELETE FROM backup_parts WHERE user_id = ?1", id),
    q(env, "DELETE FROM backups WHERE user_id = ?1", id),
    q(env, "DELETE FROM messages WHERE user_id = ?1", id),
    q(env, "DELETE FROM subs WHERE user_id = ?1", id),
    q(env, "DELETE FROM attempts WHERE user_id = ?1", id),
    q(env, "DELETE FROM users WHERE id = ?1", id)
  ]);
}

/* Cloud backup: the app's data, compressed and split by the client into parts of at most
   400 KB so each fits comfortably in one D1 row. */
const PART_MAX = 600000, PARTS_MAX = 40;
const VERSION_RE = /^[a-z0-9]{6,24}$/;
async function backupRoutes(request, env, user, path){
  const method = request.method;
  if(path === "/api/backup" && method === "GET"){
    const row = await q(env, "SELECT version, parts, bytes, updated_at AS updatedAt FROM backups WHERE user_id = ?1", user.id).first();
    return json(row ? { backup: row } : { backup: null });
  }
  const m = path.match(/^\/api\/backup\/([a-z0-9]+)\/(commit|\d+)$/);
  if(!m || !VERSION_RE.test(m[1])) return json({ error: "not_found" }, 404);
  const version = m[1], what = m[2];

  if(method === "GET" && what !== "commit"){
    const row = await q(env, "SELECT bp.data FROM backup_parts bp JOIN backups b ON b.user_id = bp.user_id AND b.version = bp.version WHERE bp.user_id = ?1 AND bp.version = ?2 AND bp.idx = ?3",
      user.id, version, Number(what)).first();
    return row ? new Response(row.data, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }) : json({ error: "not_found" }, 404);
  }

  /* Uploading is a paid feature (a trial counts); restoring your own data never is. */
  const status = await statusFor(env, user.id, await getSettings(env));
  if(status.state !== "active" && status.state !== "trial") return json({ error: "subscription_required" }, 402);

  if(method === "PUT" && what !== "commit"){
    const idx = Number(what);
    if(idx >= PARTS_MAX) return json({ error: "too_many_parts" }, 400);
    const data = await request.text();
    if(!data || data.length > PART_MAX) return json({ error: "bad_part" }, 400);
    await q(env, "INSERT OR REPLACE INTO backup_parts (user_id, version, idx, data) VALUES (?1, ?2, ?3, ?4)", user.id, version, idx, data).run();
    return json({ ok: true });
  }
  if(method === "POST" && what === "commit"){
    const r = await readBody(request, 500);
    if(r.error) return r.error;
    const parts = Number(r.body.parts);
    if(!(parts >= 1 && parts <= PARTS_MAX)) return json({ error: "bad_request" }, 400);
    const have = await q(env, "SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)),0) AS bytes FROM backup_parts WHERE user_id = ?1 AND version = ?2 AND idx < ?3", user.id, version, parts).first();
    if(have.n !== parts) return json({ error: "incomplete" }, 400);
    await env.DB.batch([
      q(env, "INSERT OR REPLACE INTO backups (user_id, version, parts, bytes, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)", user.id, version, parts, have.bytes, nowIso()),
      q(env, "DELETE FROM backup_parts WHERE user_id = ?1 AND version != ?2", user.id, version)
    ]);
    return json({ ok: true, bytes: have.bytes });
  }
  return json({ error: "not_found" }, 404);
}

/* ---------- owner endpoints ---------- */
async function adminUsers(env){
  const { results: users } = await env.DB.prepare(
    `SELECT id, name, phone, university, college, major, level, lang, product, consent_at AS consentAt,
            created_at AS createdAt, last_seen AS lastSeen, (token_hash IS NOT NULL) AS linked
     FROM users ORDER BY created_at DESC LIMIT 5000`).all();
  const now = nowIso();
  const { results: subs } = await env.DB.prepare(
    `SELECT user_id AS userId, MAX(plan) AS plan, MAX(ends_at) AS endsAt FROM subs
     WHERE revoked_at IS NULL GROUP BY user_id
     HAVING SUM(CASE WHEN starts_at <= ?1 AND ends_at > ?1 THEN 1 ELSE 0 END) > 0`).bind(now).all();
  const { results: msgs } = await env.DB.prepare(
    `SELECT user_id AS userId, SUM(CASE WHEN from_admin = 0 AND read_at IS NULL THEN 1 ELSE 0 END) AS unread, MAX(created_at) AS lastAt
     FROM messages GROUP BY user_id`).all();
  const subBy = new Map(subs.map(s => [s.userId, s])), msgBy = new Map(msgs.map(m => [m.userId, m]));
  const settings = await getSettings(env);
  const trial = settings.trial_ends_at && settings.trial_ends_at > now;
  return users.map(u => {
    const s = subBy.get(u.id), m = msgBy.get(u.id);
    return { ...u, linked: !!u.linked,
      state: s ? "active" : (trial ? "trial" : "none"),
      plan: s ? s.plan : "", endsAt: s ? s.endsAt : "",
      unread: m ? m.unread : 0, lastMessageAt: m ? m.lastAt : "" };
  });
}

async function adminStats(env){
  const now = nowIso();
  const one = async (sql, ...a) => (await q(env, sql, ...a).first()).n;
  const top = async (col) => (await env.DB.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM users WHERE ${col} != '' GROUP BY ${col} ORDER BY n DESC LIMIT 8`).all()).results;
  const since = (d) => new Date(Date.now() - d * DAY).toISOString();
  const { results: daily } = await env.DB.prepare(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM users WHERE created_at > ?1 GROUP BY day ORDER BY day`).bind(since(30)).all();
  const { results: expiring } = await env.DB.prepare(
    `SELECT u.id, u.name, u.phone, MAX(s.ends_at) AS endsAt FROM subs s JOIN users u ON u.id = s.user_id
     WHERE s.revoked_at IS NULL GROUP BY u.id HAVING MAX(s.ends_at) > ?1 AND MAX(s.ends_at) < ?2 ORDER BY endsAt`).bind(now, addDays(now, 14)).all();
  return {
    users: await one("SELECT COUNT(*) AS n FROM users"),
    last7: await one("SELECT COUNT(*) AS n FROM users WHERE created_at > ?1", since(7)),
    active: await one("SELECT COUNT(DISTINCT user_id) AS n FROM subs WHERE revoked_at IS NULL AND starts_at <= ?1 AND ends_at > ?1", now),
    unreadMessages: await one("SELECT COUNT(*) AS n FROM messages WHERE from_admin = 0 AND read_at IS NULL"),
    codesUnused: await one("SELECT COUNT(*) AS n FROM codes WHERE used_by IS NULL"),
    universities: await top("university"), majors: await top("major"),
    daily, expiring
  };
}

async function adminRoutes(request, env, path){
  const method = request.method;
  let m;

  if(path === "/api/admin/users" && method === "GET") return json({ users: await adminUsers(env) });
  if(path === "/api/admin/stats" && method === "GET") return json(await adminStats(env));

  if((m = path.match(/^\/api\/admin\/users\/(\d+)$/)) && method === "DELETE"){ await wipeUser(env, Number(m[1])); return json({ ok: true }); }

  if((m = path.match(/^\/api\/admin\/users\/(\d+)\/(grant|revoke|reset-device)$/)) && method === "POST"){
    const id = Number(m[1]);
    if(!(await q(env, "SELECT id FROM users WHERE id = ?1", id).first())) return json({ error: "not_found" }, 404);
    const now = nowIso();
    if(m[2] === "reset-device"){ await q(env, "UPDATE users SET token_hash = NULL WHERE id = ?1", id).run(); return json({ ok: true }); }
    if(m[2] === "revoke"){ await q(env, "UPDATE subs SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL", now, id).run(); return json({ ok: true }); }
    const r = await readBody(request, 1000);
    if(r.error) return r.error;
    const lifetime = r.body.lifetime === true;
    const days = Math.floor(Number(r.body.days));
    if(!lifetime && !(days >= 1 && days <= 3650)) return json({ error: "bad_days" }, 400);
    const cur = await q(env, "SELECT MAX(ends_at) AS e FROM subs WHERE user_id = ?1 AND revoked_at IS NULL", id).first();
    const starts = cur && cur.e && cur.e > now && !lifetime ? cur.e : now;
    await q(env, "INSERT INTO subs (user_id, plan, source, starts_at, ends_at, note, created_at) VALUES (?1, ?2, 'admin', ?3, ?4, ?5, ?6)",
      id, lifetime ? "founder" : (clean(r.body.plan, 30) || "year"), starts, lifetime ? FOREVER : addDays(starts, days), clean(r.body.note, 200), now).run();
    return json({ ok: true });
  }

  if(path === "/api/admin/codes" && method === "POST"){
    const r = await readBody(request, 1000);
    if(r.error) return r.error;
    const count = Math.floor(Number(r.body.count)), days = Math.floor(Number(r.body.days));
    if(!(count >= 1 && count <= 200) || !(days >= 1 && days <= 3650)) return json({ error: "bad_request" }, 400);
    const plan = clean(r.body.plan, 30) || "year", note = clean(r.body.note, 120), until = clean(r.body.validUntil, 40) || null, now = nowIso();
    const made = [];
    while(made.length < count){
      const code = makeCode();
      const res = await q(env, "INSERT OR IGNORE INTO codes (code, plan, days, note, valid_until, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", code, plan, days, note, until, now).run();
      if(res.meta.changes) made.push(code);
    }
    return json({ codes: made });
  }
  if(path === "/api/admin/codes" && method === "GET"){
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.code, c.plan, c.days, c.note, c.valid_until AS validUntil, c.created_at AS createdAt, c.used_at AS usedAt, u.name AS usedByName, u.phone AS usedByPhone
       FROM codes c LEFT JOIN users u ON u.id = c.used_by ORDER BY c.id DESC LIMIT 1000`).all();
    return json({ codes: results });
  }
  if((m = path.match(/^\/api\/admin\/codes\/(\d+)$/)) && method === "DELETE"){
    await q(env, "DELETE FROM codes WHERE id = ?1 AND used_by IS NULL", Number(m[1])).run();
    return json({ ok: true });
  }

  if(path === "/api/admin/messages" && method === "GET"){
    const { results } = await env.DB.prepare(
      `SELECT u.id AS userId, u.name, u.phone,
              SUM(CASE WHEN m.from_admin = 0 AND m.read_at IS NULL THEN 1 ELSE 0 END) AS unread,
              MAX(m.created_at) AS lastAt,
              (SELECT body FROM messages WHERE user_id = u.id ORDER BY id DESC LIMIT 1) AS lastBody
       FROM messages m JOIN users u ON u.id = m.user_id GROUP BY u.id ORDER BY unread DESC, lastAt DESC LIMIT 300`).all();
    return json({ threads: results });
  }
  if((m = path.match(/^\/api\/admin\/users\/(\d+)\/messages$/))){
    const id = Number(m[1]);
    if(method === "GET"){
      const { results } = await env.DB.prepare(
        "SELECT id, from_admin AS fromAdmin, body, kind, ref, created_at AS at FROM messages WHERE user_id = ?1 ORDER BY id ASC LIMIT 500").bind(id).all();
      await q(env, "UPDATE messages SET read_at = ?1 WHERE user_id = ?2 AND from_admin = 0 AND read_at IS NULL", nowIso(), id).run();
      return json({ messages: results });
    }
    if(method === "POST"){
      const r = await readBody(request, 4000);
      if(r.error) return r.error;
      const body = cleanText(r.body.body, 1000);
      if(!body) return json({ error: "empty" }, 400);
      if(!(await q(env, "SELECT id FROM users WHERE id = ?1", id).first())) return json({ error: "not_found" }, 404);
      await q(env, "INSERT INTO messages (user_id, from_admin, body, kind, created_at) VALUES (?1, 1, ?2, 'support', ?3)", id, body, nowIso()).run();
      return json({ ok: true });
    }
  }

  if(path === "/api/admin/announcements"){
    if(method === "GET"){
      const { results } = await env.DB.prepare("SELECT id, title, body, audience, created_at AS createdAt, expires_at AS expiresAt FROM announcements ORDER BY id DESC LIMIT 100").all();
      return json({ announcements: results });
    }
    if(method === "POST"){
      const r = await readBody(request, 4000);
      if(r.error) return r.error;
      const title = clean(r.body.title, 100), body = cleanText(r.body.body, 600);
      const audience = ["all", "active", "trial", "inactive"].includes(r.body.audience) ? r.body.audience : "all";
      if(!title || !body) return json({ error: "empty" }, 400);
      await q(env, "INSERT INTO announcements (title, body, audience, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        title, body, audience, nowIso(), clean(r.body.expiresAt, 40) || null).run();
      return json({ ok: true });
    }
  }
  if((m = path.match(/^\/api\/admin\/announcements\/(\d+)$/)) && method === "DELETE"){
    await q(env, "DELETE FROM announcements WHERE id = ?1", Number(m[1])).run();
    return json({ ok: true });
  }

  if(path === "/api/admin/settings"){
    if(method === "GET") return json({ settings: await getSettings(env) });
    if(method === "PUT"){
      const r = await readBody(request, 4000);
      if(r.error) return r.error;
      const stmts = [];
      for(const k of SETTING_KEYS){
        if(!(k in r.body)) continue;
        const v = cleanText(r.body[k], 600);
        stmts.push(v ? q(env, "INSERT OR REPLACE INTO settings (k, v) VALUES (?1, ?2)", k, v) : q(env, "DELETE FROM settings WHERE k = ?1", k));
      }
      if(stmts.length) await env.DB.batch(stmts);
      return json({ ok: true, settings: await getSettings(env) });
    }
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env){
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    const method = request.method;
    try{
      await init(env);

      if(path === "/api/config" && method === "GET") return json(publicConfig(await getSettings(env)));
      if(path === "/api/register" && method === "POST") return await register(request, env);
      if(path === "/api/recover" && method === "POST") return await recover(request, env);

      if(path.startsWith("/api/admin/")){
        const ok = adminAuth(request, env);
        if(ok === null) return json({ error: "admin_not_configured" }, 503);
        if(!ok) return json({ error: "unauthorised" }, 401);
        return await adminRoutes(request, env, path);
      }

      if(path === "/api/me" || path === "/api/redeem" || path === "/api/messages" || path.startsWith("/api/backup")){
        const user = await deviceUser(request, env);
        if(!user) return json({ error: "unauthorised" }, 401);
        if(path === "/api/me" && method === "GET") return await me(request, env, user);
        if(path === "/api/me" && method === "DELETE"){ await wipeUser(env, user.id); return json({ ok: true }); }
        if(path === "/api/redeem" && method === "POST") return await redeem(request, env, user);
        if(path === "/api/messages" && method === "GET") return await listMessages(env, user);
        if(path === "/api/messages" && method === "POST") return await sendMessage(request, env, user);
        if(path.startsWith("/api/backup")) return await backupRoutes(request, env, user, path);
      }
      return json({ error: "not_found" }, 404);
    }catch(e){
      return json({ error: "server_error" }, 500);
    }
  }
};
