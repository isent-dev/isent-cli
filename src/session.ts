import { Isent, VERSION as SDK_VERSION } from "@isent/isent";
import { type Config, DEFAULT_PROFILE, loadConfig, type Profile, profileName, type StoreName, storedCredentialAccount } from "./config";
import type { Context } from "./context";
import { readKey } from "./credentials";
import { CliError, EXIT, fromIsentError } from "./errors";
import { formatTime } from "./output";
import { apiBaseUrl, apiOrigin, DEFAULT_API_ORIGIN } from "./urls";
import { VERSION } from "./version";

export interface GlobalFlags {
  profile?: string;
  json?: boolean;
  noColor?: boolean;
}

export interface Session {
  profile: string;
  key: string;
  /** Where the key came from. */
  source: "env" | StoreName;
  config: Config;
  /** The stored profile, when there is one. */
  stored: Profile | undefined;
}

/** The API origin a stored profile's key belongs to. */
export const profileOrigin = (stored: Profile): string => stored.apiOrigin ?? DEFAULT_API_ORIGIN;

/**
 * The key to use: ISENT_API_KEY wins over the profile's stored key. Null when there is neither. A stored key is only
 * ever sent to the API origin it was saved for: when ISENT_BASE_URL points elsewhere, this throws, and that API needs
 * its own key (ISENT_API_KEY, or a profile logged in with that ISENT_BASE_URL).
 */
export async function findSession(ctx: Context, flags: GlobalFlags): Promise<Session | null> {
  const config = await loadConfig(ctx);
  const profile = profileName(ctx, config, flags.profile);
  const stored = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  const fromEnv = ctx.env.ISENT_API_KEY?.trim();
  const origin = apiOrigin(ctx);
  if (fromEnv) return { profile, key: fromEnv, source: "env", config, stored };
  if (!stored) return null;
  if (profileOrigin(stored) !== origin) {
    const target = ctx.env.ISENT_BASE_URL?.trim() ? `ISENT_BASE_URL points to ${origin}` : `ISENT_BASE_URL is not set (${origin})`;
    throw new CliError(`The key of profile "${profile}" is for ${profileOrigin(stored)}, but ${target}.`, {
      exitCode: EXIT.auth,
      name: "api_origin_mismatch",
      hint: `A stored key is only sent to the API it was saved for. Set ISENT_API_KEY to a key for ${origin}, or log in to a profile for it (\`isent login --profile <name>\` with this ISENT_BASE_URL).`,
    });
  }
  const account = storedCredentialAccount(profile, stored);
  const key = await readKey(ctx, account, stored.store);
  if (!key) return null;
  return { profile, key, source: stored.store, config, stored };
}

/**
 * The API's `invalid_api_key` for a stored key past its `expiresAt` (`login --web` keys expire): says the key expired
 * and how to get a new one, in place of "revoked or mistyped". Every other error comes back as it was.
 */
export async function explainExpiredKey(ctx: Context, flags: GlobalFlags, error: unknown): Promise<unknown> {
  if (!(error instanceof CliError) || error.code !== "invalid_api_key" || ctx.env.ISENT_API_KEY?.trim()) return error;
  try {
    const config = await loadConfig(ctx);
    const profile = profileName(ctx, config, flags.profile);
    const expiresAt = Object.hasOwn(config.profiles, profile) ? config.profiles[profile]?.expiresAt : undefined;
    const time = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    if (Number.isNaN(time) || time > ctx.now()) return error;
    return new CliError(`The key of profile "${profile}" expired on ${formatTime(expiresAt)} UTC.`, {
      exitCode: EXIT.auth,
      name: error.code,
      statusCode: error.statusCode,
      requestId: error.requestId,
      hint: `Run \`isent login --web${profile === DEFAULT_PROFILE ? "" : ` --profile ${profile}`}\` again for a new key.`,
    });
  } catch {
    return error;
  }
}

export async function requireSession(ctx: Context, flags: GlobalFlags): Promise<Session> {
  const session = await findSession(ctx, flags);
  if (session) return session;
  const config = await loadConfig(ctx);
  const profile = profileName(ctx, config, flags.profile);
  const known = Object.hasOwn(config.profiles, profile);
  throw new CliError(
    known
      ? `The key for profile "${profile}" is missing from its store.`
      : `Not logged in${profile === "default" ? "" : ` (profile "${profile}")`}.`,
    {
      exitCode: EXIT.auth,
      name: "missing_api_key",
      hint: `Run \`isent login${profile === "default" ? "" : ` --profile ${profile}`}\`, or set ISENT_API_KEY.`,
    },
  );
}

/** The SDK client the commands call the API with. ISENT_BASE_URL points it at another API (a mock, staging). */
export function apiClient(ctx: Context, key: string): Isent<false> {
  return new Isent(key, {
    baseUrl: apiBaseUrl(ctx),
    fetch: ctx.fetch,
    headers: { "user-agent": `isent-cli/${VERSION} isent-typescript/${SDK_VERSION}` },
  });
}

/** The data of an SDK result, or the error as a CLI error. */
export async function unwrap<T>(result: Promise<{ data: T | null; error: import("@isent/isent").IsentError | null }>): Promise<T> {
  const { data, error } = await result;
  if (error) throw fromIsentError(error);
  return data as T;
}
