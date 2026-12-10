# Contract tests

Shared, language-neutral tests that every isent SDK runs. They check the SDK against the contract,
`openapi/isent.openapi.json`, not against a live API.

| File | What it is |
|---|---|
| `scenarios.json` | Request scenarios, run against a [Prism](https://github.com/stoplightio/prism) mock of the spec. |
| `webhook-vectors.json` | Standard Webhooks signatures every SDK must accept or reject (frozen; regenerate with `generate-webhook-vectors.mjs`). |

## Running the mock

```sh
bun install --frozen-lockfile --ignore-scripts
./node_modules/.bin/prism mock --host 127.0.0.1 --port 4010 openapi/isent.openapi.json
```

Prism serves the operations at the root (`http://127.0.0.1:4010/emails`, without `/v1`), validates every request
(path, query, headers and body) against the spec and answers from the response schemas. A request that breaks the
contract gets a 422, so a passing scenario also proves the SDK sends what the spec describes.

The TypeScript runner starts Prism itself on a free port and runs the scenarios through the built package:

```sh
bun run build && bun run test:contract # in isent-dev/isent-node
```

## Scenario format

Inputs are written as they go on the wire (snake_case JSON). Each SDK maps them to its own method and naming.

| Field | Meaning |
|---|---|
| `name` | A readable name; use it as the test name. |
| `operation` | The `operationId` in the spec (`emails.send`, `webhooks.deliveries.replay`, ...). |
| `path` | Path parameters by their name in the spec (`{ "id": "dom_1" }`). Pass them in path order. |
| `query` | Query parameters, wire names. |
| `body` | The request body, wire names. Convert keys to your SDK's naming if it has one. |
| `keep` | Paths in `body` (dot-separated, `*` for any item) holding the caller's own data: pass them through without converting keys. |
| `options.idempotency_key` | The caller's `Idempotency-Key`, instead of the generated one. |
| `options.max_retries` | The client's retry limit for this scenario (default 0). |
| `options.headers` | Extra request headers. `Prefer: code=429` asks Prism for that status. |
| `paginate.pages` | Use the SDK's auto-pagination and stop after this many requests. |

Expectations (`expect`), all checked on what went over the wire:

| Field | Meaning |
|---|---|
| `status` | HTTP status of the last response. |
| `attempts` | Number of HTTP requests sent (retries included); 1 when absent. Retries must reuse the Idempotency-Key. |
| `data_keys` | Keys the parsed data must have (wire names; convert like the SDK does). |
| `error.name` | The error's `name`; `$api_error` means any name of the spec's `ApiError` enum. |
| `error.status_code` | The error's status code: always the HTTP status. |
| `request_headers` | Request headers (lowercase). `$present` and `$absent` check only presence. |
| `request_body` | The exact JSON body sent (wire names). |
| `response_headers` | Headers the SDK must expose on the result. |
| `rejected` | `true`: the SDK refuses the call with its own argument error and sends nothing (`attempts` is 0, there is no `status`). |

Path parameters are never empty, `.` or `..`: once a URL is normalised, those segments would address another
endpoint (`/v1/emails/..` is `/v1/`). Every SDK refuses them before sending, in the form its README documents (TypeScript: an
`IsentError` named `validation_error` with no status code; Python: `ValueError`; Go: an `*isent.Error` named
`validation_error`; PHP: `InvalidArgumentException`; Java: `IllegalArgumentException`; .NET: `ArgumentException`;
Ruby and Elixir: `ArgumentError`; Rust: `Error::Config`). The `rejected` scenarios check this; other ids with dots
(`first.last@example.com`, `...`) are sent as usual.

For `paginate` scenarios, every request after the first must send `after` equal to the id of the last item received,
and keep the other query parameters.

## Reusing them from another SDK

1. Start Prism on the spec (above), or from your test harness.
2. Point a client at `http://127.0.0.1:<port>` with any `is_test_` key, wrapping its HTTP transport so you can record
   each request and response status.
3. For each scenario, call the method of `operation` with `path`, `query` or `body` and `options`, then assert
   `expect`. The TypeScript runner, `isent-dev/isent-node` (`test/contract/contract.test.ts`), is the reference.
4. Verify webhooks against `webhook-vectors.json`: set the verifier's clock to each case's `now`; `valid` cases return
   the event, the others fail with the reason given.

## What Prism cannot model

Say so here rather than faking it in a scenario.

- **Error names per status.** The spec's error responses share one `ApiError` schema whose example is
  `validation_error`, so Prism answers that name for every status. Scenarios check the status and that the name is in
  the enum; the mapping of each name (`rate_limit_exceeded`, `not_found`, ...) to its status is covered by each SDK's
  unit tests and the live smoke test.
- **`statusCode` in error bodies.** Prism fills it with `0` (the spec types it as an integer or a numeric string).
  SDKs take the status code from the HTTP status, which these scenarios enforce.
- **Idempotent replays.** Prism keeps no state: it answers `idempotent-replayed: true` (the header's only value) on
  every send, and cannot tell a replay from a first request. Scenarios check that the key is sent, reused across
  retries and that the header is exposed; replay semantics are covered by the live smoke test.
- **Pagination that ends.** Static answers always say `has_more: true` with the same ids, so a scenario walks two
  pages and checks the cursor; ending on `has_more: false` is covered by unit tests.
- **`retry-after` values.** Prism sends `retry-after: 0`, so the wait itself is covered by unit tests with fake timers;
  scenarios check which requests are retried and how often.
- **Authentication.** Prism accepts any bearer token; a missing or bad key cannot be produced except with
  `Prefer: code=401`.
- **Server-side validation beyond the schema** (unverified domains, attachment size, quotas, `scheduled_at` parsing).
