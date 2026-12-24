// Grand Ledger — Cloudflare Worker.
// Serves the app (files in /public) plus three small helpers:
//   /api/players  live OSRS player count (read from the official homepage)
//   /api/wiki     backup route to OSRS Wiki pages, if a phone can't reach the wiki directly
//   /api/forum    the community forum, stored in a D1 database
//   /api/config   settings the app reads (your Discord invite)
// and /.well-known/assetlinks.json for the Play Store app (pasted into the ASSETLINKS variable).

const JSON_H = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
const CHANNELS = ['general', 'flipping', 'skilling', 'bossing', 'quests', 'feedback'];
const UA = 'Grand Ledger fan app by Tinker Hollow (non-commercial)';
const LINK_RX = /(https?:\/\/|www\.|discord\.gg|\b[a-z0-9-]+\.(com|net|org|gg|io|co|xyz|ru|me)\b)/i;
const NAME_RX = /^[A-Za-z0-9 _-]{2,16}$/;
const POST_GAP_MS = 20000;   // one post or reply every 20 seconds per person
const IP_GAP_MS = 4000;      // and every 4 seconds per internet connection (shared wifi stays usable)
const HIDE_AT_REPORTS = 3;   // a post hides itself after 3 different people report it (never the admin's)
const ADMIN_FAIL_GAP_MS = 10000; // after a wrong admin key, that connection waits 10 seconds before trying again
// Names only the admin may use, so nobody can pretend to be you.
const RESERVED_RX = /(admin|moderator|staff|owner|official|grandledger|tinkerh[ao]llow|jagex|support)/;
const RESERVED_WORD_RX = /\bmods?\b/i;
// Pages the admin can hide from players (they see "Page being worked on" instead).
const PAGE_KEYS = ['v-home', 'm-flips', 'm-budget', 'm-money', 'm-alch', 'p-skills', 'p-train', 'p-quests', 'p-bosses', 'v-timers', 'v-forum', 's-port', 's-bank', 's-watch', 's-alerts'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, thread TEXT, ch TEXT NOT NULL, title TEXT, body TEXT NOT NULL,
     name TEXT NOT NULL, tag TEXT NOT NULL, t INTEGER NOT NULL, last INTEGER, replies INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS posts_threads ON posts (ch, thread, hidden, last)`,
  `CREATE INDEX IF NOT EXISTS posts_replies ON posts (thread, t)`,
  `CREATE TABLE IF NOT EXISTS reports (post TEXT NOT NULL, who TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (post, who))`,
  `CREATE TABLE IF NOT EXISTS ratelimit (k TEXT PRIMARY KEY, t INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bans (tag TEXT PRIMARY KEY, t INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS likes (post TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY (post, who))`
];
// Columns added after launch (kept separate so older databases get them too).
const ADD_COLUMNS = ['admin INTEGER NOT NULL DEFAULT 0', 'reply_to TEXT', 'likes INTEGER NOT NULL DEFAULT 0', 'pinned INTEGER NOT NULL DEFAULT 0'];
let schemaReady = false;

const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...JSON_H, 'Cache-Control': 'no-store', ...extra } });
// Compares the admin key without leaking how much of it matched.
async function sameKey(given, real) {
  if (!real) return false;
  const [a, b] = await Promise.all([given, real].map(x => crypto.subtle.digest('SHA-256', new TextEncoder().encode(x))));
  return crypto.subtle.timingSafeEqual(a, b);
}
async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const newId = () => Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);

async function cached(request, ttl, make, ctx) {
  const cache = caches.default, key = new Request(request.url, { method: 'GET' });
  const hit = await cache.match(key); if (hit) return hit;
  let res = await make();
  if (res.ok) { res = new Response(res.body, res); res.headers.set('Cache-Control', `public, max-age=${ttl}`); ctx.waitUntil(cache.put(key, res.clone())); }
  return res;
}

async function players() {
  try {
    const r = await fetch('https://oldschool.runescape.com/', { headers: { 'User-Agent': UA } });
    const m = (await r.text()).match(/currently\s*([\d,]+)\s*people\s*playing/i);
    if (!m) return json({ error: 'count not found' }, 502);
    return new Response(JSON.stringify({ players: Number(m[1].replace(/,/g, '')), at: Date.now() }), { headers: JSON_H });
  } catch (e) { return json({ error: 'fetch failed' }, 502); }
}

async function wiki(url) {
  const page = url.searchParams.get('page') || '';
  if (!page || page.length > 150) return json({ error: 'bad page' }, 400);
  const api = 'https://oldschool.runescape.wiki/api.php?action=parse&format=json&formatversion=2&prop=text&redirects=1'
    + '&disableeditsection=1&disablelimitreport=1&page=' + encodeURIComponent(page);
  try {
    const r = await fetch(api, { headers: { 'User-Agent': UA } });
    return new Response(await r.text(), { status: r.ok ? 200 : 502, headers: JSON_H });
  } catch (e) { return json({ error: 'fetch failed' }, 502); }
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(q => env.DB.prepare(q)));
  for (const c of ADD_COLUMNS) { try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN ' + c).run(); } catch (e) { /* already there */ } }
  schemaReady = true;
}
// The admin password, set in Cloudflare (Settings → Variables and Secrets) as FORUM_ADMIN_KEY.
// Any capitalisation works, and it can be a Secret or a plain Variable.
function adminKey(env) {
  if (env.FORUM_ADMIN_KEY) return String(env.FORUM_ADMIN_KEY);
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'forum_admin_key' && env[k]) return String(env[k]);
  return '';
}
async function hiddenPages(env) {
  if (!env.DB) return [];
  try {
    await ensureSchema(env);
    const row = await env.DB.prepare("SELECT v FROM settings WHERE k = 'hidden'").first();
    const list = row ? JSON.parse(row.v) : [];
    return Array.isArray(list) ? list.filter(k => PAGE_KEYS.includes(k)) : [];
  } catch (e) { return []; }
}
async function config(env) {
  const discord = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+$/.test(env.DISCORD_INVITE || '') ? env.DISCORD_INVITE : '';
  return json({ discord, hidden: await hiddenPages(env), adminReady: !!adminKey(env) });
}

async function forum(request, env, url) {
  if (!env.DB) return json({ error: 'The forum database is not connected yet.' }, 503);
  await ensureSchema(env);
  const now = Date.now();

  if (request.method === 'GET') {
    const thread = url.searchParams.get('thread');
    if (thread) {
      const post = await env.DB.prepare('SELECT id, ch, title, body, name, tag, t, replies, admin, likes, pinned FROM posts WHERE id = ? AND thread IS NULL AND hidden = 0').bind(thread).first();
      if (!post) return json({ error: 'That post was removed or does not exist.' }, 404);
      const { results } = await env.DB.prepare('SELECT id, body, name, tag, t, admin, likes, reply_to FROM posts WHERE thread = ? AND hidden = 0 ORDER BY t ASC LIMIT 500').bind(thread).all();
      return json({ post, replies: results });
    }
    const ch = url.searchParams.get('ch') || 'all';
    if (ch !== 'all' && !CHANNELS.includes(ch)) return json({ error: 'bad channel' }, 400);
    const cols = `id, ch, title, substr(body, 1, 160) AS preview, name, tag, t, last, replies, admin, likes, pinned,
      (SELECT r.name FROM posts r WHERE r.thread = p.id AND r.hidden = 0 ORDER BY r.t DESC LIMIT 1) AS lastName`;
    const q = ch === 'all'
      ? env.DB.prepare(`SELECT ${cols} FROM posts p WHERE thread IS NULL AND hidden = 0 ORDER BY pinned DESC, last DESC LIMIT 150`)
      : env.DB.prepare(`SELECT ${cols} FROM posts p WHERE ch = ? AND thread IS NULL AND hidden = 0 ORDER BY pinned DESC, last DESC LIMIT 150`).bind(ch);
    const { results } = await q.all();
    return json({ threads: results });
  }
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const client = String(b.client || '');
  if (!/^[a-z0-9]{20,64}$/i.test(client)) return json({ error: 'bad client id' }, 400);
  const tag = (await sha('gl-user:' + client)).slice(0, 6);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipKey = 'ip:' + (await sha('gl-ip:' + ip + (env.FORUM_SALT || ''))).slice(0, 16);

  // Admin check. Only runs when the app sends a key (the owner's phone, after it's typed into Settings).
  let isAdmin = false;
  if (b.admin) {
    const failKey = 'bad:' + ipKey;
    const fail = await env.DB.prepare('SELECT t FROM ratelimit WHERE k = ?').bind(failKey).first();
    if (fail && now - fail.t < ADMIN_FAIL_GAP_MS) return json({ error: 'Wrong admin key. Wait a few seconds and try again.' }, 429);
    const realKey = adminKey(env);
    isAdmin = await sameKey(String(b.admin), realKey);
    if (!isAdmin) {
      await env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind(failKey, now).run();
      return json({ error: realKey ? 'That admin key is wrong. Check it in Settings → Forum.' : 'No admin key has been set up in Cloudflare yet.' }, 403);
    }
  }
  if (b.action === 'check') return json({ ok: true, admin: isAdmin, tag });

  // Admin-only tools: hide pages, see and lift bans.
  if (b.action === 'pages' || b.action === 'bans' || b.action === 'unban') {
    if (!isAdmin) return json({ error: 'Only the admin can do that.' }, 403);
    if (b.action === 'pages') {
      const hidden = [...new Set((Array.isArray(b.hidden) ? b.hidden : []).map(String))].filter(k => PAGE_KEYS.includes(k));
      await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('hidden', ?)").bind(JSON.stringify(hidden)).run();
      return json({ ok: true, hidden });
    }
    if (b.action === 'bans') {
      const { results } = await env.DB.prepare('SELECT b.tag, b.t, (SELECT name FROM posts p WHERE p.tag = b.tag ORDER BY p.t DESC LIMIT 1) AS name FROM bans b ORDER BY b.t DESC LIMIT 200').all();
      return json({ bans: results });
    }
    const target = String(b.tag || '');
    if (!/^[0-9a-f]{6}$/.test(target)) return json({ error: 'bad tag' }, 400);
    await env.DB.prepare('DELETE FROM bans WHERE tag = ?').bind(target).run();
    return json({ ok: true });
  }

  if (b.action === 'post' || b.action === 'reply') {
    if (b.agree !== true) return json({ error: 'Please accept the community rules first.' }, 400);
    if (await env.DB.prepare('SELECT 1 FROM bans WHERE tag = ?').bind(tag).first()) return json({ error: 'You can’t post on this forum.' }, 403);
    const name = clean(b.name, 16);
    if (!NAME_RX.test(name)) return json({ error: 'Pick a name with 2–16 letters, numbers, spaces, _ or -.' }, 400);
    if (!isAdmin && (RESERVED_RX.test(name.toLowerCase().replace(/[ _-]/g, '')) || RESERVED_WORD_RX.test(name))) return json({ error: 'That name is saved for the app team. Please pick another.' }, 400);
    const body = clean(b.body, b.action === 'post' ? 2000 : 1000);
    if (body.length < 2) return json({ error: 'Write something first.' }, 400);
    const title = b.action === 'post' ? clean(b.title, 80) : null;
    if (b.action === 'post' && title.length < 4) return json({ error: 'Give your post a title (4+ characters).' }, 400);
    if (LINK_RX.test(body) || (title && LINK_RX.test(title))) return json({ error: 'Links aren’t allowed, to keep out scams and spam.' }, 400);

    const userKey = 'u:' + tag;
    const { results: rl } = await env.DB.prepare('SELECT k, t FROM ratelimit WHERE k IN (?, ?)').bind(ipKey, userKey).all();
    if (!isAdmin && rl.some(r => now - r.t < (r.k === userKey ? POST_GAP_MS : IP_GAP_MS))) return json({ error: 'Slow down — wait a few seconds between posts.' }, 429);

    const id = newId(), stmts = [
      env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind(ipKey, now),
      env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind(userKey, now)
    ];
    if (b.action === 'post') {
      const ch = CHANNELS.includes(b.ch) ? b.ch : 'general';
      stmts.push(env.DB.prepare('INSERT INTO posts (id, thread, ch, title, body, name, tag, t, last, admin) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, ch, title, body, name, tag, now, now, isAdmin ? 1 : 0));
    } else {
      const parent = await env.DB.prepare('SELECT ch FROM posts WHERE id = ? AND thread IS NULL AND hidden = 0').bind(String(b.thread || '')).first();
      if (!parent) return json({ error: 'That post was removed.' }, 404);
      let replyTo = null;
      if (b.reply_to) {
        const target = await env.DB.prepare('SELECT id FROM posts WHERE id = ? AND thread = ?').bind(String(b.reply_to), String(b.thread)).first();
        if (target) replyTo = target.id;
      }
      stmts.push(env.DB.prepare('INSERT INTO posts (id, thread, ch, title, body, name, tag, t, last, admin, reply_to) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)').bind(id, b.thread, parent.ch, body, name, tag, now, now, isAdmin ? 1 : 0, replyTo));
      stmts.push(env.DB.prepare('UPDATE posts SET replies = replies + 1, last = ? WHERE id = ?').bind(now, b.thread));
    }
    await env.DB.batch(stmts);
    return json({ ok: true, id, tag, admin: isAdmin });
  }

  // Hides a post (and, for a thread, everything in it); keeps the thread's reply count right.
  async function hidePost(post) {
    if (post.hidden) return;
    const stmts = [env.DB.prepare('UPDATE posts SET hidden = 1 WHERE id = ? OR thread = ?').bind(post.id, post.thread ? '__none__' : post.id)];
    if (post.thread) stmts.push(env.DB.prepare('UPDATE posts SET replies = MAX(replies - 1, 0) WHERE id = ?').bind(post.thread));
    await env.DB.batch(stmts);
  }

  if (b.action === 'like') {
    const id = String(b.id || '');
    const post = await env.DB.prepare('SELECT id FROM posts WHERE id = ? AND hidden = 0').bind(id).first();
    if (!post) return json({ error: 'That post was removed.' }, 404);
    const had = await env.DB.prepare('SELECT 1 FROM likes WHERE post = ? AND who = ?').bind(id, tag).first();
    await env.DB.batch(had
      ? [env.DB.prepare('DELETE FROM likes WHERE post = ? AND who = ?').bind(id, tag), env.DB.prepare('UPDATE posts SET likes = MAX(likes - 1, 0) WHERE id = ?').bind(id)]
      : [env.DB.prepare('INSERT INTO likes (post, who) VALUES (?, ?)').bind(id, tag), env.DB.prepare('UPDATE posts SET likes = likes + 1 WHERE id = ?').bind(id)]);
    const row = await env.DB.prepare('SELECT likes FROM posts WHERE id = ?').bind(id).first();
    return json({ ok: true, liked: !had, likes: row ? row.likes : 0 });
  }

  if (b.action === 'report') {
    const id = String(b.id || '');
    const post = await env.DB.prepare('SELECT id, thread, admin, hidden FROM posts WHERE id = ?').bind(id).first();
    if (!post || post.admin) return json({ ok: true });
    await env.DB.prepare('INSERT OR IGNORE INTO reports (post, who, t) VALUES (?, ?, ?)').bind(id, tag, now).run();
    const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE post = ?').bind(id).first();
    if (c.n >= HIDE_AT_REPORTS) await hidePost(post);
    return json({ ok: true });
  }

  if (b.action === 'delete' || b.action === 'ban' || b.action === 'pin') {
    if (!isAdmin) return json({ error: 'Wrong admin key.' }, 403);
    if (b.action === 'delete') {
      const post = await env.DB.prepare('SELECT id, thread, hidden FROM posts WHERE id = ?').bind(String(b.id || '')).first();
      if (post) await hidePost(post);
      return json({ ok: true });
    }
    if (b.action === 'pin') {
      await env.DB.prepare('UPDATE posts SET pinned = ? WHERE id = ? AND thread IS NULL').bind(b.on ? 1 : 0, String(b.id || '')).run();
      return json({ ok: true, pinned: !!b.on });
    }
    const target = String(b.tag || '');
    if (!/^[0-9a-f]{6}$/.test(target)) return json({ error: 'bad tag' }, 400);
    if (target === tag) return json({ error: 'You can’t ban yourself.' }, 400);
    await env.DB.batch([
      env.DB.prepare('INSERT OR REPLACE INTO bans (tag, t) VALUES (?, ?)').bind(target, now),
      env.DB.prepare('UPDATE posts SET hidden = 1 WHERE tag = ?').bind(target),
      env.DB.prepare('UPDATE posts SET replies = (SELECT COUNT(*) FROM posts r WHERE r.thread = posts.id AND r.hidden = 0) WHERE thread IS NULL AND id IN (SELECT DISTINCT thread FROM posts WHERE tag = ? AND thread IS NOT NULL)').bind(target)
    ]);
    return json({ ok: true });
  }
  return json({ error: 'unknown action' }, 400);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: { ...JSON_H, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' } });
    if (url.pathname === '/api/players') return cached(request, 60, players, ctx);
    if (url.pathname === '/api/wiki') return cached(request, 3600, () => wiki(url), ctx);
    if (url.pathname === '/api/forum') return forum(request, env, url);
    if (url.pathname === '/api/config') return config(env);
    if (url.pathname === '/.well-known/assetlinks.json') return new Response(env.ASSETLINKS || '[]', { headers: { 'Content-Type': 'application/json' } });
    return env.ASSETS.fetch(request);
  }
};
