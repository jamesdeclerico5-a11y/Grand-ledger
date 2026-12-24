// Grand Ledger — Cloudflare Worker.
// Serves the app (files in /public) plus three small helpers:
//   /api/players  live OSRS player count (read from the official homepage)
//   /api/prices   GE prices from the OSRS Wiki, cached so the wiki isn't hit by every phone
//   /api/wiki     OSRS Wiki pages (quests, drop tables, Slayer tasks), cached for an hour
//   /api/forum    the community forum, stored in a D1 database
//   /api/config   settings the app reads (your Discord invite)
//   /api/ping     anonymous "still using the app" count for the admin's stats page
// and /.well-known/assetlinks.json for the Play Store app (pasted into the ASSETLINKS variable).

const JSON_H = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
const CHANNELS = ['general', 'flipping', 'skilling', 'bossing', 'quests', 'feedback'];
const UA = 'GrandLedger/1.0 (free, non-commercial OSRS fan app by Tinker Hollow; https://grand-ledger.tinkerhallow.workers.dev)';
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
const PAGE_KEYS = ['v-home', 'm-flips', 'm-budget', 'm-money', 'm-alch', 'p-skills', 'p-train', 'p-slayer', 'p-quests', 'p-bosses', 'p-friends', 'v-timers', 'v-forum', 's-port', 's-bank', 's-watch', 's-alerts'];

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

/* GE prices, shared through Cloudflare's cache so the OSRS Wiki sees about one request per minute
   per Cloudflare location, however many people have the app open. */
const PRICE_API = 'https://prices.runescape.wiki/api';
const PRICE_TTL = { latest: 60, '5m': 60, '1h': 300, '24h': 600, mapping: 21600, timeseries: 300 };
async function prices(request, env, url, ctx) {
  const ping = request.headers.get('X-GL-Ping');
  if (ping) ctx.waitUntil(recordPing(env, ping, request.headers.get('X-GL-App') === '1', request.headers.get('X-GL-Page') || '', false, request.headers.get('X-GL-Detail') || ''));
  const rest = url.pathname.slice('/api/prices/'.length);
  const get = async p => { const r = await fetch(`${PRICE_API}/v2/osrs/${p}`, { headers: { 'User-Agent': UA } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); };
  if (rest === 'bundle') {
    // latest + last hour + last 5 minutes in one go (what the app needs every minute)
    const res = await cached(request, 55, async () => {
      try {
        const [l, h, m] = await Promise.all([get('latest'), get('1h'), get('5m')]);
        return new Response(`{"latest":${l},"h1":${h},"m5":${m}}`, { headers: JSON_H });
      } catch (e) { return json({ error: 'prices unavailable' }, 502); }
    }, ctx);
    // tell the app whether it's open (it asks for prices every minute anyway)
    const st = await closedState(env), out = new Response(res.body, res);
    out.headers.set('X-GL-State', st.on ? encodeURIComponent(JSON.stringify(st)) : '0');
    const ann = await activeAnn(env); if (ann) out.headers.set('X-GL-Ann', encodeURIComponent(JSON.stringify(ann)));
    return out;
  }
  const m = rest.match(/^(v1|v2)\/(latest|5m|1h|24h|mapping|timeseries)$/);
  if (!m || url.search.length > 120) return json({ error: 'bad path' }, 404);
  const ttl = m[2] === '1h' && url.searchParams.has('timestamp') ? 86400 : PRICE_TTL[m[2]];
  return cached(request, ttl, async () => {
    try {
      const r = await fetch(`${PRICE_API}/${m[1]}/osrs/${m[2]}${url.search}`, { headers: { 'User-Agent': UA } });
      return new Response(await r.text(), { status: r.ok ? 200 : 502, headers: JSON_H });
    } catch (e) { return json({ error: 'prices unavailable' }, 502); }
  }, ctx);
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
// Live switches the admin flips: "close the app" (players see a closed screen and can't post) and
// "message everyone" (a note at the top of every screen, for as many seconds as the admin picks). Remembered for 10 s per server.
const ANN_MS = 30 * 60e3;   // a message reaches anyone who opens the app within 30 minutes of it being sent
let liveCache = { at: 0, v: null };
async function liveState(env) {
  if (!env.DB) return { closed: { on: false }, ann: null };
  if (liveCache.v && Date.now() - liveCache.at < 10000) return liveCache.v;
  const v = { closed: { on: false }, ann: null };
  try {
    await ensureSchema(env);
    const { results } = await env.DB.prepare("SELECT k, v FROM settings WHERE k IN ('closed', 'announce')").all();
    for (const row of results) {
      const j = JSON.parse(row.v);
      if (row.k === 'closed') v.closed = { on: !!j.on, msg: String(j.msg || ''), at: +j.at || 0 };
      if (row.k === 'announce' && j.id && j.msg) v.ann = { id: +j.id, msg: String(j.msg), at: +j.at || +j.id, secs: Math.min(300, Math.max(3, +j.secs || 10)) };
    }
  } catch (e) { }
  liveCache = { at: Date.now(), v };
  return v;
}
async function closedState(env) { return (await liveState(env)).closed; }
async function activeAnn(env) { const a = (await liveState(env)).ann; return a && Date.now() - a.at < ANN_MS ? a : null; }
async function config(env) {
  const discord = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+$/.test(env.DISCORD_INVITE || '') ? env.DISCORD_INVITE : '';
  return json({ discord, hidden: await hiddenPages(env), adminReady: !!adminKey(env), closed: await closedState(env), ann: await activeAnn(env) });
}

async function forum(request, env, url, ctx) {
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

  // Close / reopen the whole app (admin only).
  if (b.action === 'close') {
    if (!isAdmin) return json({ error: 'Only the admin can do that.' }, 403);
    const v = { on: !!b.on, msg: b.on ? clean(b.msg, 160).replace(/[<>]/g, '').replace(/\s+/g, ' ') : '', at: now };
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('closed', ?)").bind(JSON.stringify(v)).run();
    liveCache = { at: 0, v: null };
    return json({ ok: true, closed: v });
  }
  // Message everyone (admin only): shows at the top of every screen for the number of seconds picked (3 to 300).
  if (b.action === 'announce') {
    if (!isAdmin) return json({ error: 'Only the admin can do that.' }, 403);
    const msg = clean(b.msg, 200).replace(/[<>]/g, '').replace(/\s+/g, ' ');
    if (msg.length < 2) return json({ error: 'Type a message first.' }, 400);
    const secs = Math.min(300, Math.max(3, Math.round(+b.secs || 10)));   // how long it stays on screen
    const a = { id: now, msg, at: now, secs };
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('announce', ?)").bind(JSON.stringify(a)).run();
    liveCache = { at: 0, v: null };
    return json({ ok: true, ann: a });
  }
  // While the app is closed, only the admin can post, reply, like or report.
  if (!isAdmin && ['post', 'reply', 'like', 'report'].includes(b.action) && (await closedState(env)).on)
    return json({ error: 'Grand Ledger is closed right now. Try again later.' }, 503);

  // Admin-only tools: hide pages, see and lift bans.
  if (b.action === 'stats') { if (!isAdmin) return json({ error: 'Only the admin can do that.' }, 403); return json(await siteStats(env, client)); }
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

    let notify = null;
    const id = newId(), stmts = [
      env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind(ipKey, now),
      env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind(userKey, now)
    ];
    if (b.action === 'post') {
      const ch = CHANNELS.includes(b.ch) ? b.ch : 'general';
      stmts.push(env.DB.prepare('INSERT INTO posts (id, thread, ch, title, body, name, tag, t, last, admin) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, ch, title, body, name, tag, now, now, isAdmin ? 1 : 0));
    } else {
      const parent = await env.DB.prepare('SELECT ch, tag, title FROM posts WHERE id = ? AND thread IS NULL AND hidden = 0').bind(String(b.thread || '')).first();
      if (!parent) return json({ error: 'That post was removed.' }, 404);
      let replyTo = null, replyTag = null;
      if (b.reply_to) {
        const target = await env.DB.prepare('SELECT id, tag FROM posts WHERE id = ? AND thread = ?').bind(String(b.reply_to), String(b.thread)).first();
        if (target) { replyTo = target.id; replyTag = target.tag; }
      }
      stmts.push(env.DB.prepare('INSERT INTO posts (id, thread, ch, title, body, name, tag, t, last, admin, reply_to) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)').bind(id, b.thread, parent.ch, body, name, tag, now, now, isAdmin ? 1 : 0, replyTo));
      stmts.push(env.DB.prepare('UPDATE posts SET replies = replies + 1, last = ? WHERE id = ?').bind(now, b.thread));
      notify = { thread: String(b.thread), title: parent.title, fromTag: tag, fromName: name, body, toTags: [parent.tag, replyTag] };
    }
    await env.DB.batch(stmts);
    if (notify && ctx) ctx.waitUntil(notifyReply(env, notify));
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


/* ================= PUSH NOTIFICATIONS =================
   Phones subscribe with the browser's push service. We never put the message itself in the push:
   the push just wakes the app's service worker, which then asks /api/push/inbox what to show.
   The signing key (VAPID) is made by this Worker on first use and kept in the database. */
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com)$/i;
const PUSH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, tag TEXT NOT NULL, prefs TEXT NOT NULL, origin TEXT, t INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS push_subs_tag ON push_subs (tag)`,
  `CREATE TABLE IF NOT EXISTS push_alerts (endpoint TEXT NOT NULL, k TEXT NOT NULL, item INTEGER NOT NULL, name TEXT, side TEXT, dir TEXT, price INTEGER, PRIMARY KEY (endpoint, k))`,
  `CREATE TABLE IF NOT EXISTS push_timers (endpoint TEXT NOT NULL, k TEXT NOT NULL, label TEXT, loc TEXT, at INTEGER NOT NULL, PRIMARY KEY (endpoint, k))`,
  `CREATE INDEX IF NOT EXISTS push_timers_at ON push_timers (at)`,
  `CREATE TABLE IF NOT EXISTS push_fired (endpoint TEXT NOT NULL, k TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (endpoint, k))`,
  `CREATE TABLE IF NOT EXISTS push_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL, title TEXT, body TEXT, url TEXT, t INTEGER NOT NULL)`
];
let pushReady = false;
async function ensurePush(env) {
  await ensureSchema(env);
  if (!pushReady) { await env.DB.batch(PUSH_SCHEMA.map(q => env.DB.prepare(q))); pushReady = true; }
}
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = s => b64u(new TextEncoder().encode(s));
let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  let row = await env.DB.prepare("SELECT v FROM settings WHERE k = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
    await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ pub, jwk })).run();
    row = await env.DB.prepare("SELECT v FROM settings WHERE k = 'vapid'").first();
  }
  const v = JSON.parse(row.v);
  const key = await crypto.subtle.importKey('jwk', { ...v.jwk, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { pub: v.pub, key };
  return vapidCache;
}
// Sends an empty "wake up" push. Returns false if the subscription is gone for good.
async function sendPush(env, sub) {
  const { pub, key } = await vapid(env);
  const aud = new URL(sub.endpoint).origin;
  const head = b64uText(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64uText(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: sub.origin || 'https://github.com' }));
  const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + body)));
  try {
    const r = await fetch(sub.endpoint, { method: 'POST', body: '', headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${head}.${body}.${sig}, k=${pub}` } });
    if (r.status === 404 || r.status === 410) return false;
  } catch (e) { /* try again next time */ }
  return true;
}
async function dropSub(env, endpoint) {
  await env.DB.batch(['push_subs', 'push_alerts', 'push_timers', 'push_fired', 'push_inbox']
    .map(t => env.DB.prepare(`DELETE FROM ${t} WHERE endpoint = ?`).bind(endpoint)));
}
// Queue messages, then wake each phone once.
async function deliver(env, msgs) {
  if (!msgs.length) return;
  const now = Date.now();
  await env.DB.batch(msgs.map(m => env.DB.prepare('INSERT INTO push_inbox (endpoint, title, body, url, t) VALUES (?, ?, ?, ?, ?)')
    .bind(m.endpoint, m.title.slice(0, 120), (m.body || '').slice(0, 240), m.url || '/', now)));
  const eps = [...new Set(msgs.map(m => m.endpoint))].slice(0, 30);
  const subs = (await env.DB.prepare(`SELECT endpoint, origin FROM push_subs WHERE endpoint IN (${eps.map(() => '?').join(',')})`).bind(...eps).all()).results;
  for (const s of subs) if (!(await sendPush(env, s))) await dropSub(env, s.endpoint);
}
const prefsOf = s => { try { return JSON.parse(s.prefs || '{}'); } catch (e) { return {}; } };
// Tell the thread starter (and whoever was replied to) about a new forum reply.
async function notifyReply(env, { thread, title, fromTag, fromName, body, toTags }) {
  try {
    await ensurePush(env);
    const tags = [...new Set(toTags.filter(t => t && t !== fromTag))]; if (!tags.length) return;
    const subs = (await env.DB.prepare(`SELECT endpoint, prefs FROM push_subs WHERE tag IN (${tags.map(() => '?').join(',')})`).bind(...tags).all()).results;
    const msgs = subs.filter(s => prefsOf(s).forum !== false).map(s => ({ endpoint: s.endpoint, title: `💬 ${fromName} replied`, body: `${title}: ${body}`.slice(0, 200), url: '/?thread=' + encodeURIComponent(thread) }));
    await deliver(env, msgs);
  } catch (e) { console.log('reply push failed', e && e.message); }
}

async function pushApi(request, env, url) {
  if (!env.DB) return json({ error: 'Notifications aren’t set up yet.' }, 503);
  await ensurePush(env);
  const path = url.pathname.replace('/api/push/', '');
  if (path === 'key') return json({ key: (await vapid(env)).pub });
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const endpoint = String(b.endpoint || b.sub?.endpoint || '');
  let host = ''; try { const u = new URL(endpoint); if (u.protocol === 'https:') host = u.hostname; } catch (e) {}
  if (!host || !PUSH_HOSTS.test(host) || endpoint.length > 600) return json({ error: 'That push service isn’t supported.' }, 400);

  if (path === 'inbox') {
    const { results } = await env.DB.prepare('SELECT id, title, body, url FROM push_inbox WHERE endpoint = ? ORDER BY id LIMIT 10').bind(endpoint).all();
    if (results.length) await env.DB.prepare(`DELETE FROM push_inbox WHERE id IN (${results.map(() => '?').join(',')})`).bind(...results.map(r => r.id)).run();
    return json({ messages: results });
  }
  const client = String(b.client || '');
  if (!/^[a-z0-9]{20,64}$/i.test(client)) return json({ error: 'bad client id' }, 400);
  const tag = (await sha('gl-user:' + client)).slice(0, 6);
  const now = Date.now();

  if (path === 'subscribe') {
    const p = b.prefs || {};
    const prefs = JSON.stringify({ alerts: p.alerts !== false, timers: p.timers !== false, forum: p.forum !== false });
    await env.DB.prepare('INSERT OR REPLACE INTO push_subs (endpoint, tag, prefs, origin, t) VALUES (?, ?, ?, ?, ?)').bind(endpoint, tag, prefs, url.origin, now).run();
    return json({ ok: true });
  }
  const sub = await env.DB.prepare('SELECT endpoint, tag, origin FROM push_subs WHERE endpoint = ?').bind(endpoint).first();
  if (!sub) return json({ error: 'not subscribed', resubscribe: true }, 404);
  if (sub.tag !== tag) return json({ error: 'not your subscription' }, 403);

  if (path === 'unsubscribe') { await dropSub(env, endpoint); return json({ ok: true }); }
  if (path === 'sync') {
    const alerts = (Array.isArray(b.alerts) ? b.alerts : []).slice(0, 60).filter(a => Number.isInteger(a.item) && a.price > 0 && /^(above|below)$/.test(a.dir) && /^(high|low)$/.test(a.side));
    const timers = (Array.isArray(b.timers) ? b.timers : []).slice(0, 60).filter(t => t.at > now && t.at < now + 30 * 864e5);
    const stmts = [
      env.DB.prepare('DELETE FROM push_alerts WHERE endpoint = ?').bind(endpoint),
      env.DB.prepare('DELETE FROM push_timers WHERE endpoint = ?').bind(endpoint),
      ...alerts.map(a => env.DB.prepare('INSERT OR REPLACE INTO push_alerts (endpoint, k, item, name, side, dir, price) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(endpoint, String(a.k).slice(0, 80), a.item, String(a.name || 'Item').slice(0, 60), a.side, a.dir, Math.round(a.price))),
      ...timers.map(t => env.DB.prepare('INSERT OR REPLACE INTO push_timers (endpoint, k, label, loc, at) VALUES (?, ?, ?, ?, ?)')
        .bind(endpoint, String(t.k).slice(0, 40), String(t.label || 'Timer').slice(0, 80), String(t.loc || '').slice(0, 60), Math.round(t.at)))
    ];
    if (b.prefs) stmts.push(env.DB.prepare('UPDATE push_subs SET prefs = ? WHERE endpoint = ?').bind(JSON.stringify({ alerts: b.prefs.alerts !== false, timers: b.prefs.timers !== false, forum: b.prefs.forum !== false }), endpoint));
    await env.DB.batch(stmts);
    return json({ ok: true, alerts: alerts.length, timers: timers.length });
  }
  if (path === 'test') {
    const last = await env.DB.prepare('SELECT t FROM ratelimit WHERE k = ?').bind('pt:' + tag).first();
    if (last && now - last.t < 15000) return json({ error: 'Give it a few seconds between tests.' }, 429);
    await env.DB.prepare('INSERT OR REPLACE INTO ratelimit (k, t) VALUES (?, ?)').bind('pt:' + tag, now).run();
    await deliver(env, [{ endpoint, title: '🔔 Grand Ledger', body: 'Notifications are working! You’ll hear from the goblin here.', url: '/' }]);
    return json({ ok: true });
  }
  return json({ error: 'unknown' }, 404);
}

// Runs every few minutes (cron): farming timers that finished, and price alerts that hit.
async function checkPush(env) {
  if (!env.DB) return;
  await ensurePush(env);
  const now = Date.now(), msgs = [];
  const subs = new Map((await env.DB.prepare('SELECT endpoint, prefs FROM push_subs').all()).results.map(s => [s.endpoint, prefsOf(s)]));

  const due = (await env.DB.prepare('SELECT endpoint, k, label, loc, at FROM push_timers WHERE at <= ? LIMIT 100').bind(now + 30000).all()).results;
  if (due.length) {
    await env.DB.batch(due.map(t => env.DB.prepare('DELETE FROM push_timers WHERE endpoint = ? AND k = ?').bind(t.endpoint, t.k)));
    for (const t of due) if (subs.get(t.endpoint)?.timers !== false) msgs.push({ endpoint: t.endpoint, title: `${t.label} is ready`, body: t.loc ? `At ${t.loc}` : 'Time to harvest!', url: '/?tab=timers' });
  }

  const alerts = (await env.DB.prepare('SELECT a.endpoint, a.k, a.item, a.name, a.side, a.dir, a.price FROM push_alerts a LEFT JOIN push_fired f ON f.endpoint = a.endpoint AND f.k = a.k WHERE f.k IS NULL LIMIT 300').all()).results
    .filter(a => subs.get(a.endpoint)?.alerts !== false);
  if (alerts.length) {
    let prices = {};
    try {
      const items = [...new Set(alerts.map(a => a.item))];
      const base = 'https://prices.runescape.wiki/api/v1/osrs/latest';
      if (items.length <= 4) {
        for (const id of items) { const r = await fetch(`${base}?id=${id}`, { headers: { 'User-Agent': UA } }); if (r.ok) Object.assign(prices, (await r.json()).data || {}); }
      } else { const r = await fetch(base, { headers: { 'User-Agent': UA } }); if (r.ok) prices = (await r.json()).data || {}; }
    } catch (e) { prices = {}; }
    const fired = [];
    for (const a of alerts) {
      const p = prices[a.item]; if (!p) continue;
      const cur = a.side === 'high' ? p.high : p.low; if (!cur) continue;
      if ((a.dir === 'above' && cur >= a.price) || (a.dir === 'below' && cur <= a.price)) {
        fired.push(env.DB.prepare('INSERT OR REPLACE INTO push_fired (endpoint, k, t) VALUES (?, ?, ?)').bind(a.endpoint, a.k, now));
        msgs.push({ endpoint: a.endpoint, title: `🔔 Price alert: ${a.name}`, body: `${a.side === 'high' ? 'Sell' : 'Buy'} price is ${cur.toLocaleString('en-US')} gp`, url: '/?item=' + a.item });
      }
    }
    if (fired.length) await env.DB.batch(fired);
  }
  await deliver(env, msgs.slice(0, 60));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM push_inbox WHERE t < ?').bind(now - 3 * 864e5),
    env.DB.prepare('DELETE FROM push_fired WHERE t < ?').bind(now - 14 * 864e5)
  ]);
}

/* ================= USAGE STATS (anonymous) =================
   While the app is open on screen it says "still here" every few minutes with a random ID made on the
   phone, plus which part of the app is open (e.g. m-budget). We keep only a scrambled version of that ID,
   the times and the page, so the admin can see how many people use the app and which parts. No names,
   no IP addresses, nothing anyone types. */
const STATS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, first INTEGER NOT NULL, last INTEGER NOT NULL, app INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS users_last ON users (last)`,
  `CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (day, id))`,
  `CREATE TABLE IF NOT EXISTS samples (t INTEGER PRIMARY KEY, n INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS page_daily (day TEXT NOT NULL, page TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (day, page, id))`
];
// Which part of the app a phone has open (same names as the admin's hide-a-page list, plus two extras).
const STAT_PAGES = [...PAGE_KEYS, 'x-item', 'x-settings'];
// What exactly is open there: an item or forum thread (by number), or a quest, boss, skill, money method,
// farming run, Slayer task/master or training skill (by name). Never anything typed, never RuneScape names.
const DETAIL_RX = /^(?:item:\d{1,9}|thread:[a-z0-9]{4,32}|(?:quest|boss|skill|method|run|task|master|train):[^\u0000-\u001f<>]{1,60})$/u;
const ACTIVE_MS = 6 * 60e3;   // "active now" = said hello in the last 6 minutes
let statsReady = false;
async function ensureStats(env) {
  await ensureSchema(env);
  if (!statsReady) {
    await env.DB.batch(STATS_SCHEMA.map(q => env.DB.prepare(q)));
    for (const c of ["page TEXT NOT NULL DEFAULT ''", "detail TEXT NOT NULL DEFAULT ''", 'page_at INTEGER NOT NULL DEFAULT 0', 'sess INTEGER NOT NULL DEFAULT 0'])
      try { await env.DB.prepare('ALTER TABLE users ADD COLUMN ' + c).run(); } catch (e) { /* already there */ }
    statsReady = true;
  }
}
const TZ = 'America/New_York';
const nyDay = t => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
function nyMidnight(t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return t - (((+p.hour * 60) + +p.minute) * 60 + +p.second) * 1000 - (t % 1000);
}
// page: what's open on screen (or ''); bye: the app was just put away, so stop counting it as online.
async function recordPing(env, raw, app, page, bye, detail) {
  try {
    if (!env.DB || !/^[a-z0-9]{20,64}$/i.test(raw || '')) return;
    await ensureStats(env);
    const id = (await sha('gl-stat:' + raw)).slice(0, 16), now = Date.now();
    if (bye) { await env.DB.prepare('UPDATE users SET last = MIN(last, ?) WHERE id = ?').bind(now - ACTIVE_MS - 1000, id).run(); return; }
    const pg = STAT_PAGES.includes(page) ? page : '';
    let dt = ''; try { dt = decodeURIComponent(detail || ''); } catch (e) { }
    dt = pg && DETAIL_RX.test(dt) ? dt : '';
    // (in SQLite every users.x below is the value from before this update)
    const ops = [
      env.DB.prepare(`INSERT INTO users (id, first, last, app, page, detail, page_at, sess) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?2, ?2)
        ON CONFLICT(id) DO UPDATE SET
          sess = CASE WHEN users.last < ?6 OR users.sess = 0 THEN excluded.last ELSE users.sess END,
          page_at = CASE WHEN excluded.page <> '' AND (excluded.page <> users.page OR excluded.detail <> users.detail OR users.last < ?6 OR users.page_at = 0)
            THEN excluded.last ELSE users.page_at END,
          detail = CASE WHEN excluded.page <> '' THEN excluded.detail ELSE users.detail END,
          page = CASE WHEN excluded.page <> '' THEN excluded.page ELSE users.page END,
          last = excluded.last, app = MAX(users.app, excluded.app)`).bind(id, now, app ? 1 : 0, pg, dt, now - ACTIVE_MS),
      env.DB.prepare('INSERT OR IGNORE INTO daily (day, id) VALUES (?, ?)').bind(nyDay(now), id)
    ];
    if (pg) ops.push(env.DB.prepare('INSERT OR IGNORE INTO page_daily (day, page, id) VALUES (?, ?, ?)').bind(nyDay(now), pg, id));
    await env.DB.batch(ops);
  } catch (e) { console.log('ping failed', e && e.message); }
}
async function siteStats(env, meRaw) {
  await ensureStats(env); await ensurePush(env);
  const now = Date.now(), mid = nyMidnight(now), day = n => nyDay(now - n * 864e5);
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b);
  const r = await env.DB.batch([
    q('SELECT COUNT(*) AS n FROM users WHERE last > ?', now - ACTIVE_MS),
    q('SELECT COUNT(*) AS n FROM daily WHERE day = ?', day(0)),
    q('SELECT COUNT(DISTINCT id) AS n FROM daily WHERE day >= ?', day(6)),
    q('SELECT COUNT(DISTINCT id) AS n FROM daily WHERE day >= ?', day(29)),
    q('SELECT COUNT(*) AS n, COALESCE(SUM(app), 0) AS a FROM users'),
    q('SELECT COUNT(*) AS n FROM users WHERE first >= ?', mid),
    q('SELECT day, COUNT(*) AS n FROM daily WHERE day >= ? GROUP BY day ORDER BY day', day(13)),
    q('SELECT t, n FROM samples WHERE t > ? ORDER BY t', now - 864e5),
    q('SELECT COUNT(*) AS n FROM posts WHERE hidden = 0'),
    q('SELECT COUNT(*) AS n FROM posts WHERE hidden = 0 AND t >= ?', mid),
    q('SELECT COUNT(*) AS n FROM push_subs'),
    q("SELECT page, COUNT(*) AS n FROM users WHERE last > ? AND page <> '' GROUP BY page", now - ACTIVE_MS),
    q('SELECT page, COUNT(*) AS n FROM page_daily WHERE day = ? GROUP BY page', day(0)),
    q('SELECT page, COUNT(DISTINCT id) AS n FROM page_daily WHERE day >= ? GROUP BY page', day(6)),
    q('SELECT id, page, detail, page_at, sess, app, first FROM users WHERE last > ? ORDER BY page_at DESC LIMIT 60', now - ACTIVE_MS)
  ]);
  // everyone online right now and exactly what they have open (no IDs leave the server)
  const meId = /^[a-z0-9]{20,64}$/i.test(meRaw || '') ? (await sha('gl-stat:' + meRaw)).slice(0, 16) : '';
  const live = r[14].results.map(u => ({ page: u.page, detail: u.detail, pageAt: u.page_at || now, sess: u.sess || u.page_at || now, app: u.app, isNew: u.first >= mid, me: u.id === meId }));
  const tids = [...new Set(live.map(u => (/^thread:([a-z0-9]+)$/.exec(u.detail) || [])[1]).filter(Boolean))].slice(0, 60);
  const threads = {};
  if (tids.length) {
    const t = await env.DB.prepare(`SELECT id, title FROM posts WHERE thread IS NULL AND hidden = 0 AND id IN (${tids.map(() => '?').join(',')})`).bind(...tids).all();
    for (const x of t.results) threads[x.id] = x.title;
  }
  // one row per part of the app: people on it now, different people today, different people this week
  const pages = {};
  for (const [i, k] of [[11, 'now'], [12, 'today'], [13, 'week']])
    for (const row of r[i].results) (pages[row.page] ||= { page: row.page, now: 0, today: 0, week: 0 })[k] = row.n;
  const one = i => r[i].results[0] || {};
  const samples = r[7].results;
  return {
    at: now, activeNow: one(0).n, today: one(1).n, week: one(2).n, month: one(3).n,
    allTime: one(4).n, installed: one(4).a, newToday: one(5).n,
    days: r[6].results, samples, peakToday: Math.max(one(0).n, ...samples.filter(s => s.t >= mid).map(s => s.n)),
    posts: one(8).n, postsToday: one(9).n, pushSubs: one(10).n,
    pages: Object.values(pages).sort((a, b) => b.now - a.now || b.today - a.today || b.week - a.week),
    live, threads
  };
}
// Every cron run: remember how many people are on right now (for the 24-hour chart), tidy old rows.
async function sampleStats(env) {
  if (!env.DB) return;
  await ensureStats(env);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO samples (t, n) VALUES (?, (SELECT COUNT(*) FROM users WHERE last > ?))').bind(now, now - ACTIVE_MS),
    env.DB.prepare('DELETE FROM samples WHERE t < ?').bind(now - 14 * 864e5),
    env.DB.prepare('DELETE FROM daily WHERE day < ?').bind(nyDay(now - 90 * 864e5)),
    env.DB.prepare('DELETE FROM page_daily WHERE day < ?').bind(nyDay(now - 90 * 864e5))
  ]);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: { ...JSON_H, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' } });
    if (url.pathname === '/api/players') return cached(request, 60, players, ctx);
    if (url.pathname === '/api/wiki') return cached(request, 3600, () => wiki(url), ctx);
    if (url.pathname.startsWith('/api/prices/')) return prices(request, env, url, ctx);
    if (url.pathname === '/api/ping') { const sp = url.searchParams; ctx.waitUntil(recordPing(env, sp.get('c'), sp.get('app') === '1', sp.get('p') || '', sp.get('bye') === '1', encodeURIComponent(sp.get('d') || ''))); return new Response(null, { status: 204, headers: JSON_H }); }
    if (url.pathname === '/api/forum') return forum(request, env, url, ctx);
    if (url.pathname.startsWith('/api/push/')) return pushApi(request, env, url);
    if (url.pathname === '/api/config') return config(env);
    if (url.pathname === '/.well-known/assetlinks.json') return new Response(env.ASSETLINKS || '[]', { headers: { 'Content-Type': 'application/json' } });
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(Promise.all([checkPush(env), sampleStats(env)])); }
};
