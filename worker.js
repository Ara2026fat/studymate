/* StudyMate accounts API — runs on Cloudflare Workers with a D1 database.
   Static files are served by the platform itself; only /api/* reaches this file.

   POST   /api/register          public    a student registers (name, phone, consent)
   GET    /api/admin/users       private   list of registered users
   DELETE /api/admin/users/:id   private   remove one user

   "Private" means: header  Authorization: Bearer <ADMIN_KEY>
   ADMIN_KEY is a Worker secret set in the Cloudflare dashboard — it is never in the repo. */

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
   )`
];

let ready = null;
function init(env){
  if(!ready) ready = env.DB.batch(SCHEMA.map(sql => env.DB.prepare(sql))).catch(e => { ready = null; throw e; });
  return ready;
}

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });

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

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

function authorised(request, env){
  const key = env.ADMIN_KEY;
  if(!key) return null;                       // not configured
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if(given.length !== key.length) return false;
  let diff = 0;
  for(let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function register(request, env){
  const text = await request.text();
  if(text.length > 4000) return json({ error: "too_large" }, 400);
  let b;
  try{ b = JSON.parse(text); }catch(e){ return json({ error: "bad_json" }, 400); }

  const name = clean(b.name, 80);
  const phone = normalizePhone(b.phone);
  if(!name) return json({ error: "name_required" }, 400);
  if(!phone) return json({ error: "phone_invalid" }, 400);
  if(b.consent !== true) return json({ error: "consent_required" }, 400);

  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (name, phone, university, college, major, level, lang, product, consent_at, consent_version, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
     ON CONFLICT(phone) DO UPDATE SET
       name = excluded.name, university = excluded.university, college = excluded.college,
       major = excluded.major, level = excluded.level, lang = excluded.lang,
       updated_at = excluded.updated_at`
  ).bind(
    name, phone,
    clean(b.university, 120), clean(b.college, 120), clean(b.major, 120), clean(b.level, 60),
    clean(b.lang, 8), clean(b.product, 40) || "studymate",
    clean(b.consentAt, 40) || now, clean(b.consentVersion, 20) || "1", now
  ).run();
  return json({ ok: true });
}

export default {
  async fetch(request, env){
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    try{
      await init(env);

      if(path === "/api/register" && request.method === "POST") return await register(request, env);

      if(path.startsWith("/api/admin/")){
        const ok = authorised(request, env);
        if(ok === null) return json({ error: "admin_not_configured" }, 503);
        if(!ok) return json({ error: "unauthorised" }, 401);

        if(path === "/api/admin/users" && request.method === "GET"){
          const { results } = await env.DB.prepare(
            `SELECT id, name, phone, university, college, major, level, lang, product, consent_at, created_at, updated_at
             FROM users ORDER BY created_at DESC LIMIT 5000`
          ).all();
          return json({ users: results });
        }
        const del = path.match(/^\/api\/admin\/users\/(\d+)$/);
        if(del && request.method === "DELETE"){
          await env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(Number(del[1])).run();
          return json({ ok: true });
        }
      }
      return json({ error: "not_found" }, 404);
    }catch(e){
      return json({ error: "server_error" }, 500);
    }
  }
};
