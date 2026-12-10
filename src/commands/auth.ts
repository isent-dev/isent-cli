import { arg, bool, type Command, type CommandInput } from "../command";
import {
  checkProfileName,
  DEFAULT_PROFILE,
  loadConfig,
  nextCredentialAccount,
  type Profile,
  profileName,
  type StoreName,
  saveConfig,
  storedCredentialAccount,
  withConfigLock,
} from "../config";
import { checkKey, deleteKey, forgetKey, keyPrefix, maskKey, saveKey } from "../credentials";
import { appUrl, openBrowser, pollForToken, startDeviceAuthorization, trustedUrl } from "../device";
import { CliError, EXIT, fromIsentError, usage } from "../errors";
import { formatTime } from "../output";
import { apiClient, findSession } from "../session";
import { apiBaseUrl, apiOrigin, DEFAULT_API_ORIGIN, webLoginOrigins } from "../urls";

export const STORE_LABEL: Record<StoreName | "env", string> = {
  env: "the ISENT_API_KEY environment variable",
  "macos-keychain": "the macOS keychain",
  "secret-service": "the Secret Service keyring",
  "windows-credential-manager": "Windows Credential Manager",
  file: "the credentials file",
};

/**
 * What the key may do, from a cheap read (`GET /api-keys`): full_access, sending_access (the API answers
 * `restricted_api_key`), or an error for a key that does not work.
 */
export async function checkPermission(input: CommandInput, key: string): Promise<"full_access" | "sending_access"> {
  const { error } = await apiClient(input.ctx, key).apiKeys.list({ signal: input.ctx.signal });
  if (!error) return "full_access";
  if (error.name === "restricted_api_key") return "sending_access";
  throw fromIsentError(error);
}

async function storeProfile(input: CommandInput, profile: string, key: string, extra: Partial<Profile>): Promise<Profile> {
  const { ctx, out } = input;
  checkProfileName(profile);
  const origin = apiOrigin(ctx);
  // Each login allocates its own unique credential slot and commits the profile->slot binding under the config lock so
  // concurrent first logins or re-logins never mix keys and origins (including case-insensitive Windows targets).
  return withConfigLock(ctx, async () => {
    const config = await loadConfig(ctx);
    const takenLower = new Set<string>();
    for (const [otherName, otherProfile] of Object.entries(config.profiles)) {
      if (otherName === profile) continue;
      takenLower.add(storedCredentialAccount(otherName, otherProfile).toLowerCase());
    }
    let account = nextCredentialAccount(profile);
    while (takenLower.has(account.toLowerCase())) {
      account = nextCredentialAccount(profile);
    }
    const previous = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
    const previousAccount = previous ? storedCredentialAccount(profile, previous) : null;
    const { store, fallbackReason } = await saveKey(ctx, account, key);
    if (fallbackReason)
      out.warn(`The system keychain did not work (${fallbackReason}); the key is in the credentials file, readable by you only.`);
    const stored: Profile = {
      keyPrefix: keyPrefix(key),
      mode: key.startsWith("is_test_") ? "test" : "live",
      permission: null,
      teamName: null,
      keyId: null,
      store,
      createdAt: new Date(ctx.now()).toISOString(),
      apiOrigin: origin,
      credentialAccount: account,
      ...extra,
    };
    const first = Object.keys(config.profiles).length === 0;
    config.profiles[profile] = stored;
    if (first) config.activeProfile = profile;
    try {
      await saveConfig(ctx, config);
    } catch (error) {
      try {
        await deleteKey(ctx, account, store);
      } catch (cleanupError) {
        const saveDetail = error instanceof Error ? error.message : String(error);
        const cleanupDetail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new CliError(
          `${saveDetail} Rollback also failed to remove the newly written key for slot "${account}" from ${STORE_LABEL[store]}: ${cleanupDetail}.`,
          { hint: `Remove "${account}" from ${STORE_LABEL[store]} or revoke the key with \`isent keys delete\`.` },
        );
      }
      throw error;
    }
    // Clean up any displaced store or previous slot (including any file-fallback copy) only AFTER config.json has switched atomically.
    if (previous && previousAccount && (previous.store !== store || previousAccount !== account)) {
      try {
        await forgetKey(ctx, previousAccount, previous.store);
      } catch (cleanupError) {
        const cleanupDetail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        out.warn(
          `Could not remove the previous stored key for profile "${profile}" (slot "${previousAccount}") from ${STORE_LABEL[previous.store]}: ${cleanupDetail}. Remove that entry from ${STORE_LABEL[previous.store]} or revoke the old key with \`isent keys delete\`.`,
        );
      }
    }
    return stored;
  });
}

function loggedIn(input: CommandInput, profile: string, stored: Profile): void {
  const { out } = input;
  out.result({ profile, ...stored }, () => {
    const team = stored.teamName ? ` to ${out.c.bold(stored.teamName)}` : "";
    out.line(`${out.c.green("✓")} Logged in${team} as profile ${out.c.bold(profile)}.`);
    out.fields([
      ["Key", `${stored.keyPrefix}… (${stored.mode})`],
      ["Permission", permissionLabel(stored.permission)],
      ...(stored.expiresAt ? [["Expires", expiryLabel(stored.expiresAt)] as const] : []),
      ["Stored in", STORE_LABEL[stored.store]],
    ]);
  });
}

const permissionLabel = (permission: Profile["permission"]): string =>
  permission === "sending_access" ? "sending_access (can only send)" : (permission ?? "-");

const expiryLabel = (expiresAt: string): string => `${formatTime(expiresAt)} UTC`;

async function loginWithKey(input: CommandInput, profile: string): Promise<void> {
  const { ctx, out } = input;
  let raw: string;
  if (ctx.stdin.isTTY) {
    out.note(`Paste an API key (create one at ${appUrl(ctx)}/api-keys). Or run \`isent login --web\` to log in in the browser.`);
    raw = await ctx.prompt("API key: ", { secret: true });
  } else {
    raw = await ctx.stdin.readAll();
  }
  const key = checkKey(raw);
  const permission = await checkPermission(input, key);
  loggedIn(input, profile, await storeProfile(input, profile, key, { permission }));
}

async function loginWithBrowser(input: CommandInput, profile: string): Promise<void> {
  const { ctx, out } = input;
  // Before any request: the key may only be saved for the API that belongs to the app issuing it.
  const { appOrigin } = webLoginOrigins(ctx);
  const authorization = await startDeviceAuthorization(ctx, ctx.signal);
  const page = trustedUrl(ctx, authorization.verification_uri) ?? `${appUrl(ctx)}/cli/authorize`;
  const complete = trustedUrl(ctx, authorization.verification_uri_complete);
  out.note(`Your code: ${out.c.bold(authorization.user_code)}`);
  out.note(`Confirm it at ${out.c.cyan(page)}`);
  if (!bool(input.values, "no-browser")) {
    const opened = await openBrowser(ctx, complete ?? page);
    out.note(opened ? "Opened your browser. Waiting for you to approve…" : "Open that page in a browser. Waiting for you to approve…");
  } else {
    out.note("Waiting for you to approve…");
  }
  const token = await pollForToken(ctx, authorization, ctx.signal);
  const key = checkKey(token.api_key);
  const stored = await storeProfile(input, profile, key, {
    permission: token.permission,
    teamName: token.team_name || null,
    keyId: token.key_id || null,
    expiresAt: token.expires_at,
    appOrigin,
  });
  loggedIn(input, profile, stored);
}

export const login: Command = {
  name: "login",
  summary: "Log in: paste an API key, or approve in the browser with --web.",
  options: {
    web: {
      type: "boolean",
      description: 'Log in in the browser: creates a key named "CLI on <host>", sending-only unless you choose Full access, that expires.',
    },
    "no-browser": { type: "boolean", description: "With --web: show the link, do not open it." },
  },
  details:
    "Without --web, paste a key at the prompt, or pipe it: `pbpaste | isent login`. The key is checked with one read\n" +
    "call, then kept in the OS keychain (macOS keychain, Secret Service, Windows Credential Manager), or in\n" +
    "~/.config/isent/credentials (0600) where there is none.",
  async run(input) {
    const config = await loadConfig(input.ctx);
    const profile = profileName(input.ctx, config, input.flags.profile);
    if (input.ctx.env.ISENT_API_KEY) input.out.warn("ISENT_API_KEY is set: it overrides the stored key until you unset it.");
    // The key is checked against, and from now on only sent to, this API: say so when it is not the usual one.
    if (!input.out.json && apiOrigin(input.ctx) !== DEFAULT_API_ORIGIN)
      input.out.note(`Logging in to the API at ${apiBaseUrl(input.ctx)} (ISENT_BASE_URL); this profile's key is used only there.`);
    if (bool(input.values, "web")) await loginWithBrowser(input, profile);
    else await loginWithKey(input, profile);
  },
};

export const logout: Command = {
  name: "logout",
  summary: "Forget the profile's key (the key itself stays valid: `isent keys delete` revokes it).",
  options: { all: { type: "boolean", description: "Log out of every profile." } },
  async run({ ctx, out, flags, values }) {
    const removed = await withConfigLock(ctx, async () => {
      const config = await loadConfig(ctx);
      const names = bool(values, "all") ? Object.keys(config.profiles) : [profileName(ctx, config, flags.profile)];
      const done: string[] = [];
      for (const name of names) {
        const stored = Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
        if (!stored) continue;
        const account = storedCredentialAccount(name, stored);
        await forgetKey(ctx, account, stored.store);
        delete config.profiles[name];
        done.push(name);
      }
      if (!Object.hasOwn(config.profiles, config.activeProfile)) {
        config.activeProfile = Object.keys(config.profiles)[0] ?? DEFAULT_PROFILE;
      }
      await saveConfig(ctx, config);
      return done;
    });
    out.result({ loggedOut: removed }, () => {
      if (removed.length === 0) out.line("Not logged in.");
      else out.line(`${out.c.green("✓")} Logged out of ${removed.map((n) => out.c.bold(n)).join(", ")}.`);
      if (ctx.env.ISENT_API_KEY) out.warn("ISENT_API_KEY is still set in your environment.");
    });
  },
};

export const whoami: Command = {
  name: "whoami",
  summary: "Show the profile, the key in use and what it may do.",
  async run(input) {
    const { ctx, out, flags } = input;
    const session = await findSession(ctx, flags);
    if (!session) {
      throw new CliError("Not logged in.", {
        exitCode: EXIT.auth,
        name: "missing_api_key",
        hint: "Run `isent login`, or set ISENT_API_KEY.",
      });
    }
    const permission = await checkPermission(input, session.key);
    const info = {
      profile: session.source === "env" ? null : session.profile,
      source: session.source,
      key: maskKey(session.key),
      mode: session.key.startsWith("is_test_") ? "test" : "live",
      permission,
      teamName: session.source === "env" ? null : (session.stored?.teamName ?? null),
      expiresAt: session.source === "env" ? null : (session.stored?.expiresAt ?? null),
      baseUrl: apiBaseUrl(ctx),
    };
    out.result(info, () =>
      out.fields([
        ["Profile", info.profile ?? "- (ISENT_API_KEY)"],
        ["Team", info.teamName],
        ["Key", `${info.key} (${info.mode})`],
        ["Permission", permissionLabel(permission)],
        ["Expires", info.expiresAt ? expiryLabel(info.expiresAt) : "-"],
        ["Key from", STORE_LABEL[session.source]],
        ["API", info.baseUrl],
      ]),
    );
  },
};

export const profilesList: Command = {
  name: "profiles list",
  summary: "List the profiles you are logged in with.",
  async run({ ctx, out }) {
    const config = await loadConfig(ctx);
    const rows = Object.entries(config.profiles).map(([name, p]) => ({ name, active: name === config.activeProfile, ...p }));
    out.result(rows, () =>
      out.table(
        rows,
        [
          { header: "", value: (r) => (r.active ? "*" : "") },
          { header: "PROFILE", value: (r) => r.name },
          { header: "TEAM", value: (r) => r.teamName },
          { header: "KEY", value: (r) => `${r.keyPrefix}… (${r.mode})` },
          { header: "PERMISSION", value: (r) => r.permission },
          { header: "STORED IN", value: (r) => r.store },
        ],
        "No profiles. Run `isent login`.",
      ),
    );
  },
};

export const profilesUse: Command = {
  name: "profiles use",
  summary: "Make a profile the active one.",
  args: "<name>",
  async run({ ctx, out, args }) {
    const name = checkProfileName(arg(args, 0, "name"));
    await withConfigLock(ctx, async () => {
      const config = await loadConfig(ctx);
      if (!Object.hasOwn(config.profiles, name)) {
        throw usage(`No profile "${name}".`, `Log in to it first: isent login --profile ${name}`);
      }
      config.activeProfile = name;
      await saveConfig(ctx, config);
    });
    out.result({ activeProfile: name }, () => out.line(`${out.c.green("✓")} Using profile ${out.c.bold(name)}.`));
  },
};
