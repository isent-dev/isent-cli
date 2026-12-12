import { DEFAULT_BASE_URL } from "@isent/isent";
import type { Context } from "./context";
import { usage } from "./errors";

/** The default app, for `login --web` and links. */
export const DEFAULT_APP_URL = "https://isent.dev";

/** The default app's origin: the issuer of the keys `login --web` saves for the default API. */
export const DEFAULT_APP_ORIGIN = new URL(DEFAULT_APP_URL).origin;

/** The default API's origin: where a profile saved before profiles recorded theirs belongs. */
export const DEFAULT_API_ORIGIN = new URL(DEFAULT_BASE_URL).origin;

/** localhost, 127.0.0.0/8 and [::1]: the only hosts reached over plain http. */
export function isLoopback(url: URL): boolean {
  const host = url.hostname;
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The URL in `name` (ISENT_BASE_URL, ISENT_APP_URL), or `fallback` when it is unset, without trailing slashes.
 * It must be https: http only for a loopback host (a local mock or app), so a key never crosses the network in clear.
 */
function serviceUrl(ctx: Context, name: "ISENT_BASE_URL" | "ISENT_APP_URL", fallback: string): string {
  const untrimmed = ctx.env[name];
  if (untrimmed === undefined) return fallback;
  if (/\p{Cc}/u.test(untrimmed)) {
    throw usage(`${name} is not a valid URL.`, "Unset it, or set an https URL.");
  }
  let first = 0;
  let last = untrimmed.length;
  while (first < last && untrimmed[first] === " ") first++;
  while (last > first && untrimmed[last - 1] === " ") last--;
  const raw = untrimmed.slice(first, last);
  if (!raw) return fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw usage(`${name} is not a valid URL.`, "Unset it, or set an https URL.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
    throw usage(`${name} must be an https URL (http only for localhost).`, "Unset it, or set an https URL.");
  }
  if (url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#") || raw.includes("@")) {
    throw usage(`${name} must not include credentials, query parameters, or a fragment.`, "Unset it, or set a clean https base URL.");
  }
  if (!/^https?:\/\/[^/?#\\]+(?:\/[^?#\\]*)?$/i.test(raw)) {
    throw usage(`${name} is not a valid URL.`, "Unset it, or set an https URL.");
  }
  return url.href.replace(/\/+$/, "");
}

/** The API the CLI calls: ISENT_BASE_URL, default https://api.isent.dev/v1. */
export const apiBaseUrl = (ctx: Context): string => serviceUrl(ctx, "ISENT_BASE_URL", DEFAULT_BASE_URL);

/** The origin of `apiBaseUrl`: what a stored key is bound to. */
export const apiOrigin = (ctx: Context): string => new URL(apiBaseUrl(ctx)).origin;

/** The app's origin, for the device flow and links: ISENT_APP_URL, default https://isent.dev. */
export const appUrl = (ctx: Context): string => serviceUrl(ctx, "ISENT_APP_URL", DEFAULT_APP_URL);

/**
 * The app that issues a `login --web` key and the API the key is saved for (and so ever sent to), checked before the
 * flow starts. The app does not say which API its keys are for, so the pair is fixed here: the isent app's keys are
 * for the isent API only, and the isent API takes no other app's keys. Any other app (staging, a local one) needs both
 * ISENT_APP_URL and ISENT_BASE_URL set, and the profile records the pair.
 */
export function webLoginOrigins(ctx: Context): { appOrigin: string; apiOrigin: string } {
  const app = new URL(appUrl(ctx)).origin;
  const api = apiOrigin(ctx);
  if (app === DEFAULT_APP_ORIGIN) {
    if (api !== DEFAULT_API_ORIGIN)
      throw usage(
        `A key from ${app} is for ${DEFAULT_API_ORIGIN} only, but ISENT_BASE_URL points to ${api}.`,
        `Unset ISENT_BASE_URL, or also set ISENT_APP_URL to the app that issues keys for ${api}.`,
      );
  } else if (!ctx.env.ISENT_BASE_URL?.trim()) {
    throw usage(
      `ISENT_APP_URL points to ${app}, but ISENT_BASE_URL is not set: say which API that app's keys are for.`,
      `Set ISENT_BASE_URL to the API of ${app} too, or unset ISENT_APP_URL to log in to isent.`,
    );
  } else if (api === DEFAULT_API_ORIGIN) {
    throw usage(
      `${DEFAULT_API_ORIGIN} takes keys from ${DEFAULT_APP_ORIGIN} only, not from ${app} (ISENT_APP_URL).`,
      `Set ISENT_BASE_URL to the API of ${app}, or unset ISENT_APP_URL.`,
    );
  }
  return { appOrigin: app, apiOrigin: api };
}
