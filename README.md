# isent CLI

The isent email API from your terminal. Use it to send email, manage domains, API keys, webhooks, templates and
contacts, follow your sending live, forward webhooks to localhost, and set up the isent MCP server in your editor.

```sh
npm install -g isent-cli      # Node.js 20 or later, or Bun
brew install isent-dev/tap/isent   # a standalone binary, no Node.js needed
```

## Manage a workspace

Open browser sign-in and choose a workspace. The CLI shows only operations covered by the approved permissions and the workspace role. Use the same `--profile` for each command when you manage more than one workspace.

```sh
isent workspace login
isent workspace tools
isent workspace tools inboxes_list_threads
isent workspace call inboxes_list_threads --input '{"status":"open","limit":10}'
isent workspace logout
```

Pass `--input -` to read a JSON object from stdin. Use `--read-only` to limit a command to reads. Destructive tools require confirmation or `--yes`. Workspace logout revokes the connection. The original `isent login` command continues to manage API key profiles.

## A session

Here the login chose **Full access** in the browser. By default a browser login creates a sending-only key, which can
send but not manage domains, webhooks or lists (see [Keys and profiles](#keys-and-profiles)).

```console
$ isent login --web
Your code: WDJB-MJHT
Confirm it at https://isent.dev/cli/authorize
Opened your browser. Waiting for you to approve…
✓ Logged in to Acme as profile default.
Key         is_live_ab12… (live)
Permission  full_access
Expires     2027-03-05 10:42 UTC
Stored in   the macOS keychain

$ isent domains add mail.acme.com
✓ Added mail.acme.com (dom_8f2k…).
RECORD     TYPE  NAME                        PRIORITY  STATUS       VALUE
ownership  TXT   _isent.mail.acme.com        -         not_started  isent-verification=…
dkim       TXT   isent._domainkey.mail.acme… -         not_started  p=MIGfMA0GCSqGSIb3…
spf        TXT   send.mail.acme.com          -         not_started  v=spf1 include:…
Add these records at your DNS provider, then run: isent domains verify dom_8f2k…

$ isent send --from "Acme <hello@mail.acme.com>" --to amira@example.com --subject "Welcome" --html-file welcome.html
✓ Sent: em_01jq… to amira@example.com

$ isent logs tail
10:42:07  em_01jq…  delivered         amira@example.com  Welcome
10:42:31  em_01jr…  queued → delivered

$ isent webhooks listen --forward-to http://localhost:3000/webhooks
✓ Forwarding new events of wh_3k… to http://localhost:3000/webhooks
  Signing secret: whsec_9xK…
10:43:02  email.delivered         evt_01jr…  → 200 (14 ms)

$ isent doctor
✓ API          reachable (84 ms)
✓ Clock        in sync with the API
✓ API key      is_live_ab12… (full_access), from the macOS keychain
✓ mail.acme.com verified
All good.
```

## Commands

| Command | What it does |
| --- | --- |
| `isent login [--web] [--no-browser]` | Paste an API key (checked with one read call), or approve in the browser (`--web`). |
| `isent logout [--all]` | Forget the profile's key. The key stays valid; `isent keys delete` revokes it. |
| `isent whoami` | The profile, the key in use, what it may do, and when it expires. |
| `isent profiles list` / `use <name>` | Several accounts: `--profile <name>` on any command, or `ISENT_PROFILE`. |
| `isent send` | Send an email (see below). |
| `isent emails list` / `get <id>` / `cancel <id>` | Sent emails, one with its delivery events, cancel a scheduled one. |
| `isent emails simulate` | Preview a message and a sample event in the sandbox without sending. |
| `isent received-emails list` / `get <id>` | Search received emails and inspect a message with its attachment IDs. |
| `isent received-emails download <id> <attachment-id> --output FILE` | Save an attachment to a new file. |
| `isent logs tail [-n N] [--interval 2s]` | Follow new emails and status changes as they happen. |
| `isent domains add <name>` / `verify` / `list` / `get` / `delete` | Domains and their DNS records. |
| `isent keys list` / `create <name>` / `delete <id>` | API keys. A new key's token is shown once. |
| `isent webhooks list` / `create` / `delete` / `rotate` / `deliveries <id>` | Webhook endpoints, their secrets and deliveries. |
| `isent webhooks listen --forward-to URL` | Forward an endpoint's new events to a local URL (see below). |
| `isent templates list` / `get <id>` | Templates and their variables. |
| `isent contacts list` / `get` / `create` / `delete` | Contacts, by id or email. |
| `isent events send <event> --email ADDRESS` | Start matching automations. Use `--contact-id ID` instead for an existing contact. |
| `isent doctor` | Checks the key, the API, your clock and your domains' DNS. |
| `isent mcp install` | Adds the isent MCP server to Claude Desktop, Cursor and VS Code. |

`isent <command> --help` shows every option. Deletes, cancels and `webhooks rotate` ask before acting. Pass `--yes`
to skip the question. Without a terminal to ask at, they refuse unless `--yes` is given.

### Simulate an email

Use a test-mode key without a domain restriction. The sandbox returns an unsigned sample event and sends no email or webhook.

```sh
isent emails simulate --event email.delivered --from sender@example.com --to help@example.com --subject Hi --text Hello
```

Use `--json` for the full preview and sample event. Other supported events are `email.bounced`, `email.complained` and `email.received`.

### Received emails

Use a live full-access key. The list includes retained messages even when no shared inbox is configured.

```sh
isent received-emails list --recipient help@example.com --query invoice --limit 10
isent received-emails get em_123 --json
isent received-emails download em_123 att_456 --output invoice.pdf
```

Use `--domain-id` to filter by receiving domain. To continue, repeat the filters and pass the last email ID with `--after`.
The JSON detail includes headers, text, HTML and attachment availability. Downloads require an explicit file path
and refuse to overwrite an existing file. The command prints the saved path and size.

### send

```sh
isent send --from "Acme <hello@mail.acme.com>" --to amira@example.com --subject Hi --text "Hello"
cat welcome.html | isent send --from hello@mail.acme.com --to amira@example.com --subject Welcome --html -
isent send --from hello@mail.acme.com --to a@x.dev,b@x.dev --subject Invoice --text "Attached." --attach invoice.pdf
isent send --from hello@mail.acme.com --to amira@example.com --subject Later --text "Hi" --scheduled-at "in 1 hour"
isent send --to amira@example.com --template welcome --var name=Amira
```

The options are:

- `--to`, `--cc`, `--bcc` and `--reply-to`, each repeatable or comma-separated (quote a display name that has a comma: `--to '"Doe, Jane" <jane@example.com>'`);
- `--subject`;
- `--text` / `--html`, where `-` reads stdin, or `--text-file` / `--html-file`;
- `--attach PATH` for regular files and `--inline ID=PATH` for embedded images (repeatable, 3 MB combined).
  Pair `--inline logo=logo.png` with `--html '<img src="cid:logo">'`. Each ID must be unique within the message.
- `--scheduled-at` (ISO 8601, or "in 1 hour");
- `--idempotency-key` (one is generated if you leave it out);
- `--tag name=value`;
- `--header "Name: value"`;
- `--template ID` with `--var name=value`.

### events send

```sh
isent events send order.paid --email amira@example.com --payload '{"order_id":"order_42"}' --idempotency-key order-42 --json
```

A partial success includes `limitReached: true` and the `runs` that started. If the monthly allowance
blocks every matching run, the command reports `monthly_quota_exceeded` and exits with an error.
Reuse the same idempotency key and payload when retrying a request.

### webhooks listen

```sh
isent webhooks listen --forward-to http://localhost:3000/webhooks [--webhook wh_…] [--secret whsec_…]
```

The command works like this:

1. It watches one endpoint's deliveries. You choose it with `--webhook`; if you have only one, it is picked. At a
   terminal you are asked.
2. Each event that arrives after it starts is POSTed to `--forward-to`. The request carries the
   [Standard Webhooks](https://www.standardwebhooks.com) headers `webhook-id`, `webhook-timestamp` and
   `webhook-signature`.
3. The signature uses a local `whsec_` secret that the command prints. It is not your endpoint's real secret.
   Verify with it in development, for example with `isent/webhooks`: `verifyWebhook({ payload, headers, secret })`.
   Pass `--secret` to keep the same secret across runs.

The command polls the API every 2 seconds (`--interval`), so the endpoint keeps working as configured. No tunnel is
needed. A disabled endpoint gets no events, so the command warns when you listen to one. A redirect from `--forward-to`
is reported as its status (`302`), not followed.

## Output and scripting

- **On a terminal** you get tables and colours. Colours are off with `NO_COLOR` or `--no-color`.
- **When stdout is not a terminal**, or with `--json`, you get JSON. It is the SDK's objects, with camelCase keys.
  `logs tail` and `webhooks listen` print one JSON object per line.
- **Data goes to stdout.** Progress, prompts, warnings and errors go to stderr.
- **Nothing the API sends can drive your terminal.** Escape sequences and control characters (except tab and newline)
  in names, subjects, messages and other text from the API are removed from tables and messages. In JSON they are
  escaped (`\u001b`, `\u009b`), so the data stays exact.

On an error, stderr gets the API's error name, the status and the request id. In JSON mode that is
`{"error":{"name","message","statusCode","requestId"}}`.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done. `logs tail` and `webhooks listen` also exit 0 when you stop them with Ctrl-C. |
| 1 | The API answered with an error, a `doctor` check failed, or something unexpected happened. |
| 2 | The command line is wrong (unknown command or option, missing argument), or a confirmation is needed (`--yes`). |
| 3 | No API key, or the key is not valid or not allowed to do this. Also when a browser login was denied or expired. |
| 4 | The API could not be reached (network error or timeout). |
| 130 | Interrupted (Ctrl-C). |

## Keys and profiles

`isent login` checks the key with one read call (`GET /api-keys`). A key that the API answers with
`restricted_api_key` is valid but can only send, and the CLI says so. The key is then kept in the OS keychain, through
the tools every system ships (no native addons):

| System | Store |
| --- | --- |
| macOS | the login keychain, through `security`. The key is passed on stdin, never as an argument. |
| Linux | the Secret Service (GNOME Keyring, KWallet), through `secret-tool`. |
| Windows | Credential Manager, through PowerShell. |
| Elsewhere, or when that fails | `~/.config/isent/credentials`, readable by you only (0600). |

Other settings:

- `ISENT_CREDENTIAL_STORE=file` forces the file.
- `ISENT_API_KEY` overrides the stored key; use it in CI.
- A stored key belongs to the API it was saved for (`ISENT_BASE_URL` at login, `https://api.isent.dev` by default) and
  is sent there only. When `ISENT_BASE_URL` points to another API, the CLI refuses to use the stored key: set
  `ISENT_API_KEY`, or log in to another profile with that `ISENT_BASE_URL`.
- The keychain tools and the browser opener run by their full paths (`/usr/bin/security`, `/usr/bin/open`,
  `%SystemRoot%\System32\...`); on Linux, `secret-tool` and `xdg-open` come from the absolute folders in `PATH`,
  never from the current folder.
- Profiles and settings (never keys) are in `~/.config/isent/config.json`. On Windows that is
  `%APPDATA%\isent\config.json`. Set `ISENT_CONFIG_DIR` to move it.

`isent login --web` uses the OAuth 2.0 device flow (RFC 8628). It creates a new key named "CLI on <hostname>" in the
team you pick. The key is sending-only (`sending_access`) unless you choose **Full access** when you approve it, which
asks you to have signed in within the last few minutes. The key expires (after 90 days); the CLI records the access and
the expiry, `isent whoami` shows them, and once the key has expired a command says so: run `isent login --web` again.
See [docs/cli-device-flow.md](./docs/cli-device-flow.md).

The key is saved only for the API of the app that issued it. With the defaults that is `https://isent.dev` and
`https://api.isent.dev`. For another app (staging, a local one), set both `ISENT_APP_URL` and `ISENT_BASE_URL`; the
profile records the pair. `isent login --web` refuses to run when only one of them points elsewhere.

## Environment

| Variable | Effect |
| --- | --- |
| `ISENT_API_KEY` | The key to use, over the stored one. |
| `ISENT_PROFILE` | The profile to use. |
| `ISENT_BASE_URL` | The API base URL (default `https://api.isent.dev/v1`), for example a local mock. https only (http for `localhost`, `127.0.0.1` and `[::1]`). |
| `ISENT_APP_URL` | The app for `login --web` (default `https://isent.dev`). https only (http for loopback hosts, as above). Set `ISENT_BASE_URL` with it. |
| `ISENT_CONFIG_DIR` | Where the config and the credentials file live. |
| `ISENT_CREDENTIAL_STORE` | `file` to skip the OS keychain. |
| `NO_COLOR`, `FORCE_COLOR` | Colours off or on. |
| `ISENT_DEBUG` | Print stack traces for unexpected errors. |

## MCP

`isent mcp install` sets up the [isent MCP server](https://github.com/isent-dev/isent-mcp) for Claude Desktop, Cursor, or VS Code. It pins the server package to a published version. Run the installer again after a CLI upgrade to update your client config.

For workspace access, sign in with OAuth and give the installer the same profile name.

```sh
isent workspace login --profile support
isent mcp install --workspace support --client claude --read-only
```

The MCP server uses the CLI's saved workspace connection. OAuth tokens stay in the CLI's private configuration. For API-key access, run `isent mcp install` with your active API-key profile. For received emails, opt in with `--enable receiving`. On macOS and Linux, you can also set `--allowed-file-dirs`.

The installer detects clients or accepts `--client claude|cursor|vscode|all`. It previews changes with keys masked and asks before writing. Pass `--yes` for unattended setup. Config files with comments require a manual edit. Restart the client after setup.

## Binaries

`bun run build:binaries` compiles standalone binaries with `bun build --compile` for:

- darwin-arm64 and darwin-x64;
- linux-x64 and linux-arm64;
- windows-x64.

They go to `dist/bin/`, with a `SHA256SUMS` file. They are built so that they read no `.env`, `bunfig.toml`,
`tsconfig.json` or `package.json` from the folder they run in. CI builds them in `.github/workflows/cli-binaries.yml`.
`homebrew/isent.rb.tmpl` is the formula template for `isent-dev/homebrew-tap`.

## License

MIT
