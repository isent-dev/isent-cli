import type { Context } from "./context";
import { CliError, EXIT } from "./errors";
import { runProgram } from "./programs";
import { appUrl, isLoopback } from "./urls";
import { VERSION } from "./version";

export { appUrl };

export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  /** Seconds. */
  expires_in: number;
  /** Seconds between polls. */
  interval?: number;
}

export interface DeviceToken {
  api_key: string;
  key_id: string;
  team_name: string;
  /** What the key may do, as chosen in the browser; null from an app that does not say (it predates the field). */
  permission: "full_access" | "sending_access" | null;
  /** When the key stops working (ISO 8601); null when it does not expire, or the app does not say. */
  expires_at: string | null;
}

/** The longest one device request may take, whatever time the code has left. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A URL the CLI may open or show: https on the app's own origin (http only for a loopback app, in development).
 * The browser opens what the server sends, so it must not be able to send the user anywhere else.
 */
export function trustedUrl(ctx: Context, raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  let app: URL;
  try {
    url = new URL(raw);
    app = new URL(appUrl(ctx));
  } catch {
    return null;
  }
  if (url.origin !== app.origin) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) return null;
  return url.href;
}

/**
 * One request to the app, done within `timeoutMs`: the answer, body included, must arrive by then. Redirects are not
 * followed: the device code and the key travel only between the CLI and ISENT_APP_URL, so a 3xx answer is an error.
 */
async function post(
  ctx: Context,
  path: string,
  body: unknown,
  signal: AbortSignal,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; json: Record<string, unknown> }> {
  // AbortSignal.any is not on every runtime the CLI supports: the caller's signal and the deadline share a controller.
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener("abort", stop, { once: true });
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(0, timeoutMs),
  );
  let response: Response;
  let text: string;
  try {
    response = await ctx.fetch(`${appUrl(ctx)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": `isent-cli/${VERSION}` },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: controller.signal,
    });
    text = response.status >= 300 && response.status < 400 ? "" : await response.text();
  } catch (error) {
    if (signal.aborted) throw new CliError("Interrupted.", { exitCode: EXIT.interrupted, name: "interrupted" });
    if (timedOut) throw new CliError(`${appUrl(ctx)} did not answer in time.`, { exitCode: EXIT.network, name: "timeout" });
    throw new CliError(`Could not reach ${appUrl(ctx)}: ${error instanceof Error ? error.message : String(error)}`, {
      exitCode: EXIT.network,
      name: "network_error",
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new CliError(`${appUrl(ctx)}${path} answered with a redirect (HTTP ${response.status}); the login does not follow it.`, {
      name: "unexpected_redirect",
      statusCode: response.status,
      hint: "Set ISENT_APP_URL to the app's own address (no redirect in front of it), or unset it for https://isent.dev.",
    });
  }
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {}
  return { status: response.status, json };
}

const PERMISSIONS = new Set(["full_access", "sending_access"]);

/** The token answer's `expires_at` as ISO 8601, or null when it is missing or not a time. */
function expiry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Step 1 (RFC 8628 3.1): ask the app for a device code and a user code. */
export async function startDeviceAuthorization(ctx: Context, signal: AbortSignal): Promise<DeviceAuthorization> {
  const { status, json } = await post(ctx, "/api/cli/device", { client: "isent-cli", version: VERSION, hostname: ctx.hostname }, signal);
  if (status !== 200 || typeof json.device_code !== "string" || typeof json.user_code !== "string") {
    throw new CliError(`The app did not start the login (HTTP ${status}).`, { name: String(json.error ?? "device_authorization_failed") });
  }
  return {
    device_code: json.device_code,
    user_code: json.user_code,
    verification_uri: String(json.verification_uri ?? `${appUrl(ctx)}/cli/authorize`),
    verification_uri_complete: typeof json.verification_uri_complete === "string" ? json.verification_uri_complete : undefined,
    expires_in: Number(json.expires_in) > 0 ? Number(json.expires_in) : 600,
    interval: Number(json.interval) > 0 ? Number(json.interval) : 5,
  };
}

/** What a poll answer means, from the status (428, 429, 410, 403, 200) or an RFC 8628 `error` in the body. */
function outcome(status: number, json: Record<string, unknown>): "pending" | "slow_down" | "expired" | "denied" | "done" | "error" {
  if (status === 200) return "done";
  const error = json.error;
  if (status === 428 || error === "authorization_pending") return "pending";
  if (status === 429 || error === "slow_down") return "slow_down";
  if (status === 410 || error === "expired_token") return "expired";
  if (status === 403 || error === "access_denied") return "denied";
  return "error";
}

/**
 * Step 2 (RFC 8628 3.4, 3.5): poll for the token every `interval` seconds until the user approves, denies, or the
 * code expires. `slow_down` adds 5 seconds to the interval for the rest of the flow. Network errors and polls that
 * get no answer in time are retried until the code expires; no poll runs past that.
 */
export async function pollForToken(ctx: Context, authorization: DeviceAuthorization, signal: AbortSignal): Promise<DeviceToken> {
  let interval = (authorization.interval ?? 5) * 1000;
  const deadline = ctx.now() + authorization.expires_in * 1000;
  for (;;) {
    await ctx.sleep(interval, signal);
    if (signal.aborted) throw new CliError("Interrupted.", { exitCode: EXIT.interrupted, name: "interrupted" });
    if (ctx.now() >= deadline) break;
    let answer: { status: number; json: Record<string, unknown> };
    try {
      // No poll outlives the code: each one gets what is left of `expires_in` (at most REQUEST_TIMEOUT_MS).
      const left = Math.min(REQUEST_TIMEOUT_MS, deadline - ctx.now());
      answer = await post(ctx, "/api/cli/token", { device_code: authorization.device_code }, signal, left);
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT.network) continue;
      throw error;
    }
    switch (outcome(answer.status, answer.json)) {
      case "pending":
        continue;
      case "slow_down":
        interval += 5_000;
        continue;
      case "expired":
        break;
      case "denied": {
        // The app says why when it is not the user's choice (the team has as many keys as it may have).
        const why = typeof answer.json.error_description === "string" ? answer.json.error_description.trim() : "";
        throw new CliError(why ? `The login was refused: ${why}` : "The login was denied in the browser.", {
          exitCode: EXIT.auth,
          name: "access_denied",
        });
      }
      case "done": {
        const { api_key, key_id, team_name, permission, expires_at } = answer.json;
        if (typeof api_key !== "string")
          throw new CliError("The app approved the login but sent no API key.", { name: "invalid_response" });
        return {
          api_key,
          key_id: String(key_id ?? ""),
          team_name: String(team_name ?? ""),
          permission: typeof permission === "string" && PERMISSIONS.has(permission) ? (permission as DeviceToken["permission"]) : null,
          expires_at: expiry(expires_at),
        };
      }
      default:
        throw new CliError(`The login failed (HTTP ${answer.status}).`, { name: String(answer.json.error ?? "token_request_failed") });
    }
    break;
  }
  throw new CliError("The code expired before the login was approved.", {
    exitCode: EXIT.auth,
    name: "expired_token",
    hint: "Run `isent login --web` again.",
  });
}

/** Opens a URL in the default browser, without a shell. Returns false when it could not. */
export async function openBrowser(ctx: Context, url: string): Promise<boolean> {
  const options = { timeoutMs: 10_000 };
  const result =
    ctx.platform === "darwin"
      ? await runProgram(ctx, "open", [url], options)
      : ctx.platform === "win32"
        ? await runProgram(ctx, "rundll32", ["url.dll,FileProtocolHandler", url], options)
        : await runProgram(ctx, "xdg-open", [url], options);
  return result.code === 0;
}
