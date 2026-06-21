// kekw-worker — Cloudflare Worker
// CORS proxy for Kick channel info + optional Login-with-Kick OAuth for cleaner
// AUTO-CLIP UX. The KEKWClips site continues to work anonymously without this
// worker — login is opt-in for users who want one-click AUTO-CLIP without
// pasting an OAuth token from DevTools.
//
// Endpoints:
//   GET  /health
//   GET  /channel?slug=<name>            — KV-cached proxy of Kick channel info (CORS-blocked from browsers)
//   GET  /auth/kick/start                — begin PKCE OAuth, returns redirect URL
//   GET  /auth/kick/callback             — Kick redirects here after consent
//   GET  /auth/kick/session?sid=<id>     — check session validity, return user info
//   POST /auth/kick/logout               — invalidate a session
//   POST /chat/say                       — proxy chat POST using stored token (for AUTO-CLIP !clip)
//
// KV namespace KEKW_TOKENS holds three key shapes:
//   ch:<slug>           — channel-info cache, 60s TTL
//   state:<random>      — PKCE state during OAuth handshake, 10 min TTL
//   sess:<random>       — user session w/ access+refresh tokens, 30 day TTL
//
// CORS allowlist: itsavibecode.github.io (live) and localhost for dev.

const ALLOWED_ORIGINS = [
  'https://itsavibecode.github.io',
  'https://kekw.bookhockeys.com',     // future custom domain if added
  'http://localhost:8000',
  'http://localhost:5500',
  'http://127.0.0.1:8000',
  'http://127.0.0.1:5500',
];

const KICK_AUTH_BASE = 'https://id.kick.com';
const KICK_API_BASE  = 'https://api.kick.com';
const KICK_V2_BASE   = 'https://kick.com/api/v2';

const VERSION = '0.1.0';

// ── utilities ────────────────────────────────────────────────────────────────

function corsHeaders(req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(req, body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(req), ...extra },
  });
}

function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}

function base64UrlEncode(buf) {
  const bin = String.fromCharCode(...new Uint8Array(buf));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkceChallenge(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(hash);
}

// ── handlers ─────────────────────────────────────────────────────────────────

async function handleHealth(req, env) {
  return json(req, {
    ok: true,
    version: VERSION,
    kv_bound: typeof env.KEKW_TOKENS === 'object',
    client_id_set: !!env.KICK_CLIENT_ID,
    client_secret_set: !!env.KICK_CLIENT_SECRET,
    redirect_uri: env.KICK_REDIRECT_URI,
  });
}

async function handleChannel(req, env) {
  const url = new URL(req.url);
  const slug = (url.searchParams.get('slug') || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,30}$/.test(slug)) {
    return json(req, { error: 'bad slug' }, 400);
  }

  const cacheKey = `ch:${slug}`;
  const cached = await env.KEKW_TOKENS.get(cacheKey, 'json');
  if (cached) return json(req, { source: 'cache', ...cached });

  const r = await fetch(`${KICK_V2_BASE}/channels/${slug}`, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; kekw-worker/' + VERSION + ')',
    },
  });
  if (!r.ok) {
    return json(req, { error: 'upstream', status: r.status, slug }, 502);
  }
  const data = await r.json();

  // Cache only the fields we actually need on the client — keeps KV value small.
  const slim = {
    id: data.id,
    user_id: data.user_id,
    slug: data.slug,
    chatroom: data.chatroom && {
      id: data.chatroom.id,
      channel_id: data.chatroom.channel_id,
    },
    livestream: data.livestream && {
      id: data.livestream.id,
      is_live: data.livestream.is_live,
      start_time: data.livestream.start_time,
      viewer_count: data.livestream.viewer_count,
      session_title: data.livestream.session_title,
      thumbnail: data.livestream.thumbnail,
      categories: data.livestream.categories,
      video: data.livestream.video && { uuid: data.livestream.video.uuid },
    },
    user: data.user && {
      username: data.user.username,
      profile_pic: data.user.profile_pic,
    },
  };

  await env.KEKW_TOKENS.put(cacheKey, JSON.stringify(slim), { expirationTtl: 60 });
  return json(req, { source: 'live', ...slim });
}

async function handleAuthStart(req, env) {
  if (!env.KICK_CLIENT_ID || !env.KICK_REDIRECT_URI) {
    return json(req, { error: 'oauth not configured' }, 500);
  }

  const verifier = randomToken(48);
  const challenge = await pkceChallenge(verifier);
  const state = randomToken(24);

  const url = new URL(req.url);
  const returnTo = url.searchParams.get('return_to') || env.APP_RETURN_URL || '/';

  await env.KEKW_TOKENS.put(
    `state:${state}`,
    JSON.stringify({ verifier, return_to: returnTo, created: Date.now() }),
    { expirationTtl: 600 },
  );

  // KEKW only needs user:read (to show "Logged in as X") and chat:write
  // (to fire !clip 60 in chat for AUTO-CLIP without DevTools paste).
  const scope = 'user:read chat:write';

  const authUrl = new URL(`${KICK_AUTH_BASE}/oauth/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', env.KICK_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', env.KICK_REDIRECT_URI);
  authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return json(req, { redirect: authUrl.toString() });
}

async function handleAuthCallback(req, env) {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const err = url.searchParams.get('error');

  const returnFallback = env.APP_RETURN_URL || '/';

  if (err) {
    return Response.redirect(`${returnFallback}#kekw_error=${encodeURIComponent(err)}`, 302);
  }
  if (!code || !state) {
    return Response.redirect(`${returnFallback}#kekw_error=missing_code_or_state`, 302);
  }

  const stateBlob = await env.KEKW_TOKENS.get(`state:${state}`, 'json');
  if (!stateBlob) {
    return Response.redirect(`${returnFallback}#kekw_error=state_expired`, 302);
  }
  await env.KEKW_TOKENS.delete(`state:${state}`);

  const tokenRes = await fetch(`${KICK_AUTH_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: env.KICK_CLIENT_ID,
      client_secret: env.KICK_CLIENT_SECRET,
      redirect_uri: env.KICK_REDIRECT_URI,
      code_verifier: stateBlob.verifier,
    }),
  });

  if (!tokenRes.ok) {
    const detail = await tokenRes.text().catch(() => '');
    console.warn('[kekw-worker] token exchange failed', tokenRes.status, detail);
    return Response.redirect(`${returnFallback}#kekw_error=token_exchange_${tokenRes.status}`, 302);
  }

  const tok = await tokenRes.json();
  // Fetch user profile so we can store username alongside the token.
  const profRes = await fetch(`${KICK_API_BASE}/public/v1/users`, {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const profJson = profRes.ok ? await profRes.json() : null;
  const user = profJson?.data?.[0] || {};

  const sid = randomToken(32);
  const session = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    expires_at: Date.now() + (tok.expires_in || 3600) * 1000,
    user_id: user.user_id || null,
    username: user.name || user.username || null,
    created: Date.now(),
  };
  await env.KEKW_TOKENS.put(`sess:${sid}`, JSON.stringify(session), {
    expirationTtl: 60 * 60 * 24 * 30,  // 30 days
  });

  // Fragment params so they don't end up in server logs / referer headers.
  const redirectUrl = new URL(stateBlob.return_to || returnFallback);
  redirectUrl.hash =
    `kekw_session=${sid}` +
    (session.username ? `&kekw_user=${encodeURIComponent(session.username)}` : '');
  return Response.redirect(redirectUrl.toString(), 302);
}

async function getValidSession(env, sid) {
  if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return null;
  const sess = await env.KEKW_TOKENS.get(`sess:${sid}`, 'json');
  if (!sess) return null;
  if (Date.now() < sess.expires_at - 60_000) return { sid, ...sess };

  // Token expired — refresh.
  const r = await fetch(`${KICK_AUTH_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: sess.refresh_token,
      client_id: env.KICK_CLIENT_ID,
      client_secret: env.KICK_CLIENT_SECRET,
    }),
  });
  if (!r.ok) {
    console.warn('[kekw-worker] refresh failed', r.status);
    return null;
  }
  const tok = await r.json();
  const updated = {
    ...sess,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || sess.refresh_token,
    expires_at: Date.now() + (tok.expires_in || 3600) * 1000,
  };
  await env.KEKW_TOKENS.put(`sess:${sid}`, JSON.stringify(updated), {
    expirationTtl: 60 * 60 * 24 * 30,
  });
  return { sid, ...updated };
}

async function handleAuthSession(req, env) {
  const sid = new URL(req.url).searchParams.get('sid');
  const sess = await getValidSession(env, sid);
  if (!sess) return json(req, { ok: false }, 401);
  return json(req, {
    ok: true,
    user_id: sess.user_id,
    username: sess.username,
    expires_at: sess.expires_at,
  });
}

async function handleAuthLogout(req, env) {
  const body = await req.json().catch(() => ({}));
  const sid = body.sid;
  if (sid && /^[a-f0-9]{64}$/.test(sid)) {
    await env.KEKW_TOKENS.delete(`sess:${sid}`);
  }
  return json(req, { ok: true });
}

async function handleChatSay(req, env) {
  const body = await req.json().catch(() => null);
  if (!body) return json(req, { error: 'bad json' }, 400);

  const { sid, content, broadcaster_user_id } = body;
  if (!sid)     return json(req, { error: 'sid required' }, 400);
  if (!content) return json(req, { error: 'content required' }, 400);

  const sess = await getValidSession(env, sid);
  if (!sess) return json(req, { error: 'session invalid' }, 401);

  // Kick chat POST. If broadcaster_user_id is set + matches the logged-in user,
  // we can post as 'user'. Otherwise posting requires bot type + the bot to be
  // modded in the target channel — which is out of scope for KEKW's AUTO-CLIP
  // use case (the user is clipping streams they're viewing, not their own).
  const payload = { content: String(content).slice(0, 500), type: 'user' };
  if (broadcaster_user_id) payload.broadcaster_user_id = Number(broadcaster_user_id);

  const r = await fetch(`${KICK_API_BASE}/public/v1/chat`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${sess.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const detail = await r.text().catch(() => '');
  if (!r.ok) {
    return json(req, { ok: false, status: r.status, detail }, r.status);
  }
  return json(req, { ok: true, detail });
}

// ── router ───────────────────────────────────────────────────────────────────

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/health' || path === '/')      return handleHealth(req, env);
      if (path === '/channel' && req.method === 'GET')  return handleChannel(req, env);
      if (path === '/auth/kick/start' && req.method === 'GET')    return handleAuthStart(req, env);
      if (path === '/auth/kick/callback' && req.method === 'GET') return handleAuthCallback(req, env);
      if (path === '/auth/kick/session' && req.method === 'GET')  return handleAuthSession(req, env);
      if (path === '/auth/kick/logout' && req.method === 'POST')  return handleAuthLogout(req, env);
      if (path === '/chat/say' && req.method === 'POST')          return handleChatSay(req, env);
      return json(req, { error: 'not found', path }, 404);
    } catch (e) {
      console.error('[kekw-worker] handler error', e);
      return json(req, { error: 'worker error', message: e?.message || String(e) }, 500);
    }
  },
};
