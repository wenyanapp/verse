// Verse backend (Cloudflare Worker).
//
// 1. Sign-in: GitHub OAuth Device Flow. The app keeps the resulting GitHub
//    token (no scopes, public profile only) and sends it as a Bearer token;
//    every request is checked against ALLOWED_GITHUB_IDS. No session store and
//    no signing key are needed: the token itself is the session.
//
// Bilibili is not here: it answers every Cloudflare IP with HTTP 412, so its
// API goes through ../relay on the office PC, reachable over Tailscale.

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(req, url, env, ctx);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const status = e.status || 502;
      return json({ error: e.code || 'upstream', message: e.message }, status, cors);
    }
  },
};

async function route(req, url, env, ctx) {
  const p = url.pathname;
  if (p === '/auth/device' && req.method === 'POST') return deviceCode(env);
  if (p === '/auth/poll' && req.method === 'POST') return pollToken(req, env);

  // DEV_BYPASS_AUTH exists only for `wrangler dev --var DEV_BYPASS_AUTH:1`; it is never set in production.
  const user = env.DEV_BYPASS_AUTH === '1' ? { id: 0, login: 'dev' } : await authenticate(req, env, ctx);
  if (p === '/auth/me') return json(user);
  throw err(404, 'not_found', 'No such route');
}

// ---- Helpers ------------------------------------------------------------------------

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}

function err(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- GitHub sign-in -------------------------------------------------------------------

async function deviceCode(env) {
  if (!env.GITHUB_CLIENT_ID) throw err(500, 'not_configured', 'GITHUB_CLIENT_ID is not set');
  const res = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'verse-api' },
    body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, scope: '' }),
  });
  const d = await res.json();
  if (d.error) throw err(400, d.error, d.error_description || d.error);
  return json({ device_code: d.device_code, user_code: d.user_code, verification_uri: d.verification_uri, interval: d.interval, expires_in: d.expires_in });
}

async function pollToken(req, env) {
  const { device_code } = await req.json();
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'verse-api' },
    body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
  });
  const d = await res.json();
  // authorization_pending, slow_down, expired_token, access_denied
  if (d.error) return json({ pending: d.error === 'authorization_pending' || d.error === 'slow_down', error: d.error, interval: d.interval });
  const user = await githubUser(d.access_token);
  if (!allowedIds(env).includes(user.id)) throw err(403, 'not_allowed', `${user.login} is not allowed`);
  return json({ token: d.access_token, ...user });
}

const allowedIds = (env) => env.ALLOWED_GITHUB_IDS.split(',').map((s) => Number(s.trim()));

async function githubUser(token) {
  const res = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'verse-api' },
  });
  if (res.status === 401) throw err(401, 'signed_out', 'GitHub token is no longer valid');
  if (!res.ok) throw err(502, 'github', `GitHub ${res.status}`);
  const u = await res.json();
  return { id: u.id, login: u.login, name: u.name || u.login, avatar: u.avatar_url };
}

// Check the Bearer token, remembering a verified token for an hour so GitHub
// is not asked on every request.
async function authenticate(req, env, ctx) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw err(401, 'signed_out', 'Sign in required');
  const key = new Request(`https://auth.verse.invalid/${await sha256(token)}`);
  const hit = await caches.default.match(key);
  let user = hit ? await hit.json() : null;
  if (!user) {
    user = await githubUser(token);
    ctx.waitUntil(caches.default.put(key, json(user, 200, { 'Cache-Control': 'max-age=3600' })));
  }
  if (!allowedIds(env).includes(user.id)) throw err(403, 'not_allowed', `${user.login} is not allowed`);
  return user;
}
