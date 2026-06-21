# kekw-worker

Cloudflare Worker for [KEKWClips](https://github.com/itsavibecode/kekw). Two jobs:

1. **CORS proxy** for Kick's channel-info endpoint. The browser can't call `kick.com/api/v2/channels/{slug}` directly — the worker fetches server-side and caches results in KV for 60s.
2. **Optional Login-with-Kick** (PKCE OAuth) so KEKWClips' AUTO-CLIP can fire `!clip 60` in chat without the user pasting an OAuth token from DevTools.

The KEKWClips site continues to work anonymously without this worker. Login is opt-in. Anonymous users get the same KEKW-spike detection, highlight log, exports, and viewer-clip search they have today.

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

The user-side steps are kept deliberately small because moddeck-worker already paved this road.

### 1. Add a second redirect URI to the existing moddeck Kick app

- Go to https://dev.kick.com → log in → **My Apps** → **Moddeck**
- Add this Redirect URI alongside the existing one:
  ```
  https://kekw-worker.sevendwarfs.workers.dev/auth/kick/callback
  ```
- Save. (Don't change anything else — the Client ID, secret, and scopes stay the same.)

### 2. Create the KV namespace

In PowerShell from this folder:

```powershell
wrangler kv namespace create KEKW_TOKENS
```

It prints something like:
```
{ binding = "KEKW_TOKENS", id = "abc123def456..." }
```

Paste that `id` into `wrangler.toml` in place of `REPLACE_AFTER_wrangler_kv_namespace_create`.

### 3. Set the Client Secret

Same value you used for `moddeck-worker`:

```powershell
wrangler secret put KICK_CLIENT_SECRET
```

Paste the secret into the terminal prompt. (Never paste secrets into chat with Claude — use this command.)

### 4. First deploy

```powershell
wrangler deploy
```

This provisions `https://kekw-worker.sevendwarfs.workers.dev`. Verify it works:

```powershell
curl https://kekw-worker.sevendwarfs.workers.dev/health
```

Expected response: `{"ok":true,"version":"0.1.0","kv_bound":true,"client_id_set":true,"client_secret_set":true,...}`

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

## Path A vs Path B

Currently configured for **Path B** — uses moddeck's Kick app (`KICK_CLIENT_ID = 01KTFN1XEM335BE7QAKXD15G0H`). The consent screen says "Moddeck wants access" even though the user clicked Login on KEKWClips. Functional, but confusing branding.

**To migrate to Path A** (separate KEKWClips Kick app):
1. Register a new app at dev.kick.com named "KEKWClips" with the same Redirect URI
2. Swap `KICK_CLIENT_ID` in `wrangler.toml` to the new app's Client ID
3. `wrangler secret put KICK_CLIENT_SECRET` with the new app's secret
4. `wrangler deploy`

Existing logged-in users would need to re-authorize once. Token storage uses its own KV namespace (separate from moddeck), so nothing breaks on moddeck's side.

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
