# `isent login --web`: the CLI device flow

`isent login --web` logs the CLI in without anyone copying a key. It uses the OAuth 2.0 Device Authorization Grant
([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)), with a fixed client and statuses in place of OAuth error
bodies. The result is a new API key, created for this machine: sending-only unless the approver chooses full access, and
with an expiry.

This page is the contract between the CLI (`src/device.ts`) and the app (`isent.dev`), which implements
the two endpoints and the approval page. The base URL is `https://isent.dev`, set by `ISENT_APP_URL` (for example
`http://localhost:3000` in development). The CLI accepts only an https `ISENT_APP_URL`, or http on a loopback host.

The app does not say which API its keys are for, so the CLI fixes the pair before it starts, and saves the key for
that API only (`apiOrigin` in the profile; a stored key is never sent to another origin):

- `https://isent.dev` issues keys for `https://api.isent.dev` only. With `ISENT_APP_URL` unset (or set to it) and
  `ISENT_BASE_URL` pointing elsewhere, `isent login --web` refuses to start (exit 2).
- Any other app needs `ISENT_BASE_URL` set too, to an API other than `https://api.isent.dev`. The profile records both
  origins (`appOrigin`, `apiOrigin`).

## Sequence

```text
CLI                                   App (isent.dev)                         Browser (signed in)
 │ POST /api/cli/device ──────────────▶│ create device_code + user_code
 │◀──────────── device_code, user_code │
 │ show user_code, open verification_uri_complete ───────────────────────────▶│ GET /cli/authorize?code=…
 │                                     │◀──────────── confirm the code, choose the team, Approve or Deny
 │ POST /api/cli/token (every interval)│
 │◀──────────── 428 authorization_pending (until approved)
 │◀──────────── 200 { api_key, key_id, team_name, permission, expires_at }  (once)
 │ store the key in the OS keychain
```

## 1. Device authorization request

`POST /api/cli/device`, with no authentication.

```http
POST /api/cli/device
Content-Type: application/json

{ "client": "isent-cli", "version": "0.1.0", "hostname": "amiras-macbook" }
```

`hostname` names the key ("CLI on amiras-macbook"). Treat every field as untrusted display text: trim it, limit its
length, and strip control characters.

The answer is `200`:

```json
{
  "device_code": "dc_6f0c…",
  "user_code": "WDJB-MJHT",
  "verification_uri": "https://isent.dev/cli/authorize",
  "verification_uri_complete": "https://isent.dev/cli/authorize?code=WDJB-MJHT",
  "expires_in": 600,
  "interval": 5
}
```

| Field | Requirement |
| --- | --- |
| `device_code` | At least 128 bits of randomness, opaque. Store only a hash. It is the secret that the poll presents. |
| `user_code` | Short and easy to read aloud. RFC 8628 6.1 suggests 8 characters from an alphabet without vowels or look-alikes, such as `BCDFGHJKLMNPQRSTVWXZ`, shown as `XXXX-XXXX`. Compare it case-insensitively and ignore the dash. |
| `verification_uri` | The approval page. The CLI opens or shows it only when it is on the same origin as `ISENT_APP_URL`, over https (http only on loopback). |
| `verification_uri_complete` | Optional: the page with the code filled in. The CLI opens it in the browser; the page must still ask the user to confirm the code (RFC 8628 5.4). |
| `expires_in` | Seconds until both codes expire. 600 is a good value. |
| `interval` | The minimum number of seconds between polls. 5 is a good value. |

Rate-limit this endpoint per IP, for example 10 a minute.

## 2. User approval

`GET /cli/authorize[?code=…]` is a dashboard page that requires a session (sign in first if needed). It shows:

- the code to confirm, or a field to type it into;
- the device: `client`, `version` and `hostname`;
- when the request was made;
- the team the key will belong to;
- the key's access: **Sending access** (the default) or **Full access**, which needs a recent sign-in;
- **Approve** and **Deny** buttons.

On Approve, mark the device code approved for that user, team and access. On Deny, mark it denied. Limit failed code entries
per session: user codes are short, so they can be guessed (RFC 8628 5.1).

## 3. Polling for the token

`POST /api/cli/token`, with no authentication; the `device_code` is the credential.

```http
POST /api/cli/token
Content-Type: application/json

{ "device_code": "dc_6f0c…" }
```

| Status | Body | Meaning, and what the CLI does |
| --- | --- | --- |
| `428` | `{ "error": "authorization_pending" }` | Not approved yet. The CLI waits `interval` seconds and polls again. |
| `429` | `{ "error": "slow_down" }` | The CLI polled too fast. It adds 5 seconds to its interval for the rest of the flow (RFC 8628 3.5). |
| `410` | `{ "error": "expired_token" }` | The code expired, or was already used. The CLI stops with exit code 3. |
| `403` | `{ "error": "access_denied" }` | The user denied the request, or the app refused the key (`error_description` says why, for example the team has as many keys as it may have). The CLI shows the description and stops with exit code 3. |
| `200` | `{ "api_key", "key_id", "team_name", "permission", "expires_at" }` | Approved. See below. |

The CLI reads the status first. It also accepts the RFC 8628 `error` values in the body.

When the app answers `200`, it **creates a new API key** in the approving user's team, with the access chosen on the
approval page: `sending_access` by default, `full_access` only when the approver chose it. The key expires
(90 days by default). It is named `CLI on <hostname>`, so it shows on the API keys page and can be revoked
there. The app returns the token in this answer **once**, then consumes the device code: any later poll answers `410`.

```json
{
  "api_key": "is_live_…",
  "key_id": "key_01jq…",
  "team_name": "Acme",
  "permission": "sending_access",
  "expires_at": "2027-03-05T10:42:00.000Z"
}
```

| Field | Meaning |
| --- | --- |
| `permission` | `sending_access` (can only send) or `full_access`. An app that predates the field sends none: the CLI then records the access as unknown, never as full access. |
| `expires_at` | When the key stops working (ISO 8601), or `null` when it does not expire. |

The app must also:

- enforce `interval`: a poll sooner than `interval` seconds after the last one answers `429`;
- never return the key from any other endpoint;
- never log `device_code`, `api_key` or the request bodies.

Once `expires_in` has passed, the CLI stops polling and reports the expiry, whatever the app answers. Network errors
during polling are retried until then. Every request has a deadline (30 seconds, and a poll never more than what is
left of `expires_in`), so a hanging answer cannot hold the flow past the code's lifetime. The CLI never follows a
redirect from either endpoint: a `3xx` answer stops the flow (exit 1), so the device code and the key go only to
`ISENT_APP_URL`. Ctrl-C stops the flow with exit code 130.

## 4. After the token

The CLI stores the key in the OS keychain for the profile (see the CLI README), and records `team_name`, `key_id`,
`permission`, `expires_at` (as `expiresAt`), and the app and API origins in `~/.config/isent/config.json`. Profiles
saved before these fields were recorded keep working. `isent login` and `isent whoami` show the access and the expiry.
When the API answers `invalid_api_key` to a stored key past its `expiresAt`, the CLI says the key expired and to run
`isent login --web` again. It does not store the device code. `isent logout` forgets the key on this machine;
revoke it with `isent keys delete <key_id>` or on the API keys page.

## Testing

`test/device.test.ts` runs the flow against a mock of both endpoints. It covers:

- pending, `slow_down` (the interval grows by 5 seconds);
- approval and storage, with the `permission` and `expires_at` the app sends (and none from an older app);
- denial, a refusal with `error_description`, and expiry (exit 3);
- the `expires_in` deadline, also for a poll that never gets an answer;
- refusing to follow a redirect from either endpoint;
- the app and API pair: refusing a key from one app for another's API;
- Ctrl-C (exit 130);
- refusing to open a verification URL on another origin;
- `ISENT_APP_URL`, and refusing one that is plain http on a host other than loopback.
