# kekw-worker

Cloudflare Worker for [KEKWClips](https://github.com/itsavibecode/kekw). Two jobs, **only one of which ships in v0.1.x**:

1. **CORS proxy** for Kick's channel-info endpoint (✅ active). The browser can't call `kick.com/api/v2/channels/{slug}` directly — the worker fetches server-side and caches results in KV for 60s. Replaces the rotating 5-proxy fallback in the KEKWClips site.
2. **Login-with-Kick** PKCE OAuth (🟡 code present, endpoints dormant) — for one-click AUTO-CLIP without DevTools paste. Requires its own Kick dev app, but the account is currently at the 2-app limit (Moddeck + botbookhockeys/empirex). Endpoints sit unused until a slot opens or another approach is chosen. AUTO-CLIP keeps using the existing DevTools-paste path in the meantime.

The KEKWClips site works anonymously without this worker at all — the worker is purely an upgrade.

---

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET  | `/health` | Sanity check — returns version + KV/secret status |
| GET  | `/channel?slug={name}` | Proxy + KV-cache (60s) for Kick channel info |
| GET  | `/auth/kick/start?return_to={url}` | Begin PKCE OAuth, returns `{redirect}` to send the browser to |
| GET  | `/auth/kick/callback` | Kick redirects here after consent; sets session, redirects browser back to `return_to#kekw_session=…` |
| GET  | `/auth/kick/session?sid={id}` | Check session validity, return `{user_id, username, expires_at}` |
| POST | `/auth/kick/logout` | Body: `{sid}` — invalidate a session |
| POST | `/chat/say` | Body: `{sid, content, broadcaster_user_id}` — proxy chat POST (for `!clip 60`) |

---

## Setup (one-time, on your end)

Only 2 steps for the channel-proxy build. The Login-with-Kick steps are skipped until a Kick app slot frees up — see [Login deferred](#login-deferred) below.

### 1. Create the KV namespace

In PowerShell from this folder:

```powershell
wrangler kv namespace create KEKW_TOKENS
```

It prints something like:
```
{ binding = "KEKW_TOKENS", id = "abc123def456..." }
```

Paste that `id` into `wrangler.toml` in place of `REPLACE_AFTER_wrangler_kv_namespace_create`.

### 2. First deploy

```powershell
wrangler deploy
```

This provisions `https://kekw-worker.sevendwarfs.workers.dev`. Verify it works:

```powershell
curl https://kekw-worker.sevendwarfs.workers.dev/health
curl "https://kekw-worker.sevendwarfs.workers.dev/channel?slug=ac7ionman"
```

Expected `/health` response: `{"ok":true,"version":"0.1.0","kv_bound":true,...,"client_secret_set":false,...}`. The `client_secret_set: false` is expected — OAuth isn't wired yet.

---

## Login deferred

The OAuth code in `src/index.js` (`/auth/kick/*`, `/chat/say`) is fully written and tested-by-inspection, but blocked on infrastructure: **dev.kick.com limits 2 apps per account**, and both slots are currently used:

- **Moddeck** — moddeck-worker
- **botbookhockeys** — empirex

Sharing one of those existing apps would require routing through that app's single Redirect URI — Kick's dev portal appears to only allow one URI per app, so this isn't an option.

**Resume Login work when any of these happens:**
- A Kick app slot opens up (e.g., empirex/botbookhockeys is decommissioned or migrated)
- Kick raises the app-per-account limit
- A separate Kick account becomes worthwhile (added identity / brand concerns)
- We commit to a multiplexing OAuth dispatcher (one app for all sevendwarfs products, routing by state parameter) — non-trivial

When that happens: register the app, set `KICK_CLIENT_ID` in `wrangler.toml`, run `wrangler secret put KICK_CLIENT_SECRET`, redeploy. The endpoint code is already there.

For now, **AUTO-CLIP keeps using the DevTools-paste path** documented in the v0.18 OAuth ? HELP modal on the site. Not pretty, but functional and unchanged from current behavior.

---

## Configuration values

| Var | Where | Value |
|---|---|---|
| `KICK_CLIENT_ID` | `wrangler.toml` `[vars]` | `01KTFN1XEM335BE7QAKXD15G0H` (moddeck's, public) |
| `KICK_REDIRECT_URI` | `wrangler.toml` `[vars]` | `https://kekw-worker.sevendwarfs.workers.dev/auth/kick/callback` |
| `APP_RETURN_URL` | `wrangler.toml` `[vars]` | `https://itsavibecode.github.io/kekw/` |
| `KICK_CLIENT_SECRET` | `wrangler secret put` | (from moddeck-worker's secret store) |
| `KEKW_TOKENS` | `wrangler.toml` `[[kv_namespaces]]` | KV namespace ID, fill in after step 2 |

---

## KV layout

| Key | Value | TTL |
|---|---|---|
| `ch:{slug}` | Slimmed Kick channel-info JSON | 60s |
| `state:{token}` | `{verifier, return_to, created}` PKCE state during handshake | 10 min |
| `sess:{sid}` | `{access_token, refresh_token, expires_at, user_id, username, created}` | 30 days |

---


## Local dev

```powershell
wrangler dev
```

Local URL prints in the terminal (typically `http://localhost:8787`). The KV namespace works in `--local` mode (data persists under `.wrangler/` until `wrangler kv namespace delete`).

---

## Related

- [itsavibecode/kekw](https://github.com/itsavibecode/kekw) — the site this worker serves
- [itsavibecode/moddeck](https://github.com/itsavibecode/moddeck) + `moddeck-worker` — sibling project, shares the Kick app under Path B
