import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  expandWindowsSddlTrustees,
  hasPrivateFilePermissions,
  tightenWindowsAcl,
  verifyWindowsAclSddl,
  windowsCanonicalizeSddlCommand,
  windowsProtectedCreateCommand,
  windowsSystemExecutable,
  withConfigLock,
  writePrivateFile,
} from "../src/config";
import { exec as realExec } from "../src/context";
import { maskKey, windowsCredentialCommand } from "../src/credentials";
import { apiError, cli, type ExecCall, fakeBin, json, KEY, LIVE_KEY, list, tempDir, testContext } from "./helpers";

const keysOk = () => json(list([]));
const config = (home: string) => JSON.parse(readFileSync(join(home, "config", "config.json"), "utf8"));
const credentials = (home: string) => JSON.parse(readFileSync(join(home, "config", "credentials"), "utf8"));

describe("login with a key", () => {
  it("reads a pasted key at a hidden prompt, checks it with one read, and stores it", async () => {
    const home = tempDir();
    const result = await cli(["login"], { home, tty: true, answers: [`  ${KEY}  `], api: keysOk, env: { NO_COLOR: "1" } });
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual(["API key: "]);
    expect(result.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(["GET /v1/api-keys"]);
    expect(result.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(result.stdout).toContain("Logged in as profile default.");
    expect(result.stdout).toContain("is_test_0123… (test)");
    expect(result.stdout).not.toContain(KEY);
    expect(config(home)).toMatchObject({
      activeProfile: "default",
      profiles: { default: { keyPrefix: "is_test_0123", mode: "test", permission: "full_access", store: "file" } },
    });
    expect(JSON.stringify(config(home))).not.toContain(KEY);
    const slot = config(home).profiles.default.credentialAccount;
    expect(slot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(credentials(home)).toEqual({ profiles: { [slot]: KEY } });
    expect(await hasPrivateFilePermissions(join(home, "config", "credentials"))).toBe(true);
    expect(await hasPrivateFilePermissions(join(home, "config", "config.json"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(home, "config", "credentials")).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, "config", "config.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("reads the key from stdin when it is not a terminal", async () => {
    const home = tempDir();
    const result = await cli(["login", "--profile", "ci"], { home, stdin: `${LIVE_KEY}\n`, api: keysOk });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ profile: "ci", mode: "live", permission: "full_access" });
    const slot = config(home).profiles.ci.credentialAccount;
    expect(slot).toMatch(/^ci--[0-9a-f]{16}$/);
    expect(credentials(home).profiles[slot]).toBe(LIVE_KEY);
    // The first profile becomes the active one.
    expect(config(home).activeProfile).toBe("ci");
  });

  it("accepts a sending-only key (the API answers restricted_api_key) and says so", async () => {
    const result = await cli(["login"], { stdin: KEY, api: () => apiError(403, "restricted_api_key", "This key can only send.") });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).permission).toBe("sending_access");
  });

  it("refuses a malformed or invalid key, and stores nothing", async () => {
    const home = tempDir();
    const malformed = await cli(["login"], { home, stdin: "sk_nope" });
    expect(malformed.code).toBe(3);
    expect(malformed.calls).toHaveLength(0);
    const invalid = await cli(["login"], { home, stdin: KEY, api: () => apiError(401, "invalid_api_key", "The API key is not valid.") });
    expect(invalid.code).toBe(3);
    expect(JSON.parse(invalid.stderr).error.name).toBe("invalid_api_key");
    expect(() => readFileSync(join(home, "config", "credentials"))).toThrow();
  });

  it("warns that ISENT_API_KEY overrides the stored key", async () => {
    const result = await cli(["login"], { stdin: KEY, api: keysOk, env: { ISENT_API_KEY: LIVE_KEY } });
    expect(result.stderr).toContain("ISENT_API_KEY is set");
  });

  it("isolates unique per-login credential slots across sequential and concurrent first logins", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: KEY, api: keysOk });
    const firstSlot = config(home).profiles.default.credentialAccount;
    expect(firstSlot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(credentials(home).profiles).toEqual({ [firstSlot]: KEY });
    const stagingLogin = await cli(["login"], {
      home,
      stdin: LIVE_KEY,
      api: keysOk,
      env: { ISENT_BASE_URL: "https://staging.isent.test/v1" },
    });
    expect(stagingLogin.code).toBe(0);
    const slot = config(home).profiles.default.credentialAccount;
    expect(slot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(slot).not.toBe(firstSlot);
    expect(credentials(home).profiles).toEqual({ [slot]: LIVE_KEY });
    const whoami = await cli(["whoami"], {
      home,
      api: keysOk,
      env: { ISENT_BASE_URL: "https://staging.isent.test/v1" },
    });
    expect(whoami.code).toBe(0);
    expect(JSON.parse(whoami.stdout).key).toBe(maskKey(LIVE_KEY));

    // Concurrent first logins for the same profile against two different origins must never mix one login's key with
    // the other login's origin.
    const freshHome = tempDir();
    const [loginA, loginB] = await Promise.all([
      cli(["login"], { home: freshHome, stdin: KEY, api: keysOk, env: { ISENT_BASE_URL: "https://origin-a.test/v1" } }),
      cli(["login"], { home: freshHome, stdin: LIVE_KEY, api: keysOk, env: { ISENT_BASE_URL: "https://origin-b.test/v1" } }),
    ]);
    expect(loginA.code).toBe(0);
    expect(loginB.code).toBe(0);
    const winner = config(freshHome).profiles.default;
    const winnerKey = credentials(freshHome).profiles[winner.credentialAccount];
    if (winner.apiOrigin === "https://origin-a.test") {
      expect(winnerKey).toBe(KEY);
    } else {
      expect(winner.apiOrigin).toBe("https://origin-b.test");
      expect(winnerKey).toBe(LIVE_KEY);
    }
  });
});

describe("the OS keychain", () => {
  it("stores on macOS with `security -i`, the key on stdin and never in the arguments", async () => {
    const home = tempDir();
    let stored = "";
    const exec = (call: ExecCall) => {
      if (call.args[0] === "-i") {
        stored = /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password")
        return stored ? { code: 0, stdout: `${stored}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const env = { ISENT_CREDENTIAL_STORE: undefined };
    const login = await cli(["login"], { home, stdin: KEY, api: keysOk, platform: "darwin", exec, env });
    expect(login.code).toBe(0);
    for (const call of login.execs) expect(call.args.join(" ")).not.toContain(KEY);
    // By its absolute path: never a `security` in the current folder or elsewhere on PATH.
    const macSlot = config(home).profiles.default.credentialAccount;
    expect(macSlot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(login.execs[0]).toMatchObject({ command: "/usr/bin/security", args: ["-i"] });
    expect(login.execs[0]!.input).toBe(`add-generic-password -U -s isent-cli -a ${macSlot} -l "isent CLI (${macSlot})" -w ${KEY}\n`);
    expect(config(home).profiles.default.store).toBe("macos-keychain");

    const whoami = await cli(["whoami"], { home, api: keysOk, platform: "darwin", exec, env });
    expect(JSON.parse(whoami.stdout)).toMatchObject({
      profile: "default",
      source: "macos-keychain",
      key: maskKey(KEY),
      permission: "full_access",
    });
    expect(whoami.execs.at(-1)!.args).toEqual(["find-generic-password", "-s", "isent-cli", "-a", macSlot, "-w"]);

    const logout = await cli(["logout"], { home, platform: "darwin", exec, env });
    expect(logout.code).toBe(0);
    expect(logout.execs.map((e) => e.args)).toContainEqual(["delete-generic-password", "-s", "isent-cli", "-a", macSlot]);
    expect(config(home).profiles).toEqual({});
  });

  it("stores on Linux with secret-tool, the key on stdin", async () => {
    const home = tempDir();
    let stored = "";
    const exec = (call: ExecCall) => {
      if (call.args[0] === "store") stored = call.input ?? "";
      if (call.args[0] === "lookup") return { code: stored ? 0 : 1, stdout: stored, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const bin = fakeBin("secret-tool");
    const result = await cli(["login"], { home, stdin: KEY, api: keysOk, exec, env: { ISENT_CREDENTIAL_STORE: undefined, PATH: bin } });
    const linuxSlot = config(home).profiles.default.credentialAccount;
    expect(linuxSlot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(result.execs[0]).toEqual({
      command: join(bin, "secret-tool"),
      args: ["store", `--label=isent CLI (${linuxSlot})`, "service", "isent-cli", "account", linuxSlot],
      input: KEY,
    });
    expect(config(home).profiles.default.store).toBe("secret-service");
  });

  it("falls back to the credentials file (0600) when the keychain does not work", async () => {
    const home = tempDir();
    const result = await cli(["login"], { home, stdin: KEY, api: keysOk, env: { ISENT_CREDENTIAL_STORE: undefined } });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("The system keychain did not work");
    expect(config(home).profiles.default.store).toBe("file");
    const fallbackSlot = config(home).profiles.default.credentialAccount;
    expect(credentials(home).profiles[fallbackSlot]).toBe(KEY);
    expect(await hasPrivateFilePermissions(join(home, "config", "credentials"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(home, "config", "credentials")).mode & 0o777).toBe(0o600);
    }
  });

  it("drives Windows Credential Manager through PowerShell with the secret on stdin", async () => {
    const home = tempDir();
    let stored = "";
    const exec = (call: ExecCall) => {
      const script = Buffer.from(call.args.at(-1)!, "base64").toString("utf16le");
      if (script.includes("::Write(")) stored = call.input ?? "";
      if (script.includes("::Read(")) return stored ? { code: 0, stdout: stored, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await cli(["login"], {
      home,
      stdin: KEY,
      api: keysOk,
      platform: "win32",
      exec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(result.code).toBe(0);
    expect(result.execs[0]!.command).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(result.execs[0]!.args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
    expect(result.execs[0]!.input).toBe(KEY);
    const winSlot = config(home).profiles.default.credentialAccount;
    expect(winSlot).toMatch(/^default--[0-9a-f]{16}$/);
    expect(result.execs[0]!.env).toEqual({
      ISENT_CREDENTIAL_TARGET: `isent-cli:${winSlot}`,
      ISENT_CREDENTIAL_USER: winSlot,
    });
    expect(config(home).profiles.default.store).toBe("windows-credential-manager");
    const script = Buffer.from(windowsCredentialCommand("get", "work").at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("[IsentCredential]::Read($env:ISENT_CREDENTIAL_TARGET)");
    expect(script).not.toContain("work");
    expect(script).toContain("CredReadW");
    expect(() => windowsCredentialCommand("get", "work'; calc")).toThrow();
  });
});

describe("profiles, whoami and logout", () => {
  it("keeps several profiles, switches between them, and uses --profile and ISENT_PROFILE", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: KEY, api: keysOk });
    await cli(["login", "--profile", "work"], { home, stdin: LIVE_KEY, api: keysOk });
    const listed = JSON.parse((await cli(["profiles", "list"], { home })).stdout);
    expect(listed.map((p: { name: string; active: boolean }) => [p.name, p.active])).toEqual([
      ["default", true],
      ["work", false],
    ]);
    const work = await cli(["emails", "list"], { home, api: () => json(list([])), env: { ISENT_PROFILE: "work" } });
    expect(work.calls[0]!.headers.authorization).toBe(`Bearer ${LIVE_KEY}`);
    expect((await cli(["profiles", "use", "work"], { home })).code).toBe(0);
    const now = await cli(["emails", "list"], { home, api: () => json(list([])) });
    expect(now.calls[0]!.headers.authorization).toBe(`Bearer ${LIVE_KEY}`);
    const flag = await cli(["emails", "list", "--profile", "default"], { home, api: () => json(list([])) });
    expect(flag.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect((await cli(["profiles", "use", "nope"], { home })).code).toBe(2);
    expect((await cli(["emails", "list", "--profile", "../x"], { home })).code).toBe(2);
    for (const forbidden of ["__proto__", "prototype", "constructor", "toString"]) {
      const attempt = await cli(["login", "--profile", forbidden], { home, stdin: KEY, api: keysOk });
      expect(attempt.code).toBe(2);
      expect(Object.hasOwn(credentials(home).profiles, forbidden)).toBe(false);
    }
  });

  it("lets ISENT_API_KEY win over the stored key", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: KEY, api: keysOk });
    const result = await cli(["whoami"], { home, api: keysOk, env: { ISENT_API_KEY: LIVE_KEY } });
    expect(JSON.parse(result.stdout)).toMatchObject({ source: "env", key: maskKey(LIVE_KEY), mode: "live" });
  });

  it("logs out of one profile or all, and whoami then exits 3", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: KEY, api: keysOk });
    await cli(["login", "--profile", "work"], { home, stdin: LIVE_KEY, api: keysOk });
    expect(JSON.parse((await cli(["logout", "--all"], { home })).stdout)).toEqual({ loggedOut: ["default", "work"] });
    expect(credentials(home)).toEqual({ profiles: {} });
    expect((await cli(["whoami"], { home })).code).toBe(3);
  });

  it("shows a web login's expiry, reads profiles saved before it was recorded, and says when the key has expired", async () => {
    const home = tempDir();
    const web = { api_key: LIVE_KEY, key_id: "key_9", team_name: "Acme", permission: "sending_access", expires_at: "2027-03-05T10:00:00Z" };
    const app = (call: { url: URL }) =>
      call.url.pathname === "/api/cli/device"
        ? json({
            device_code: "d",
            user_code: "WDJB-MJHT",
            verification_uri: "https://app.test/cli/authorize",
            expires_in: 600,
            interval: 5,
          })
        : json(web);
    expect((await cli(["login", "--web", "--no-browser", "--profile", "work"], { home, api: app })).code).toBe(0);
    const restricted = () => apiError(403, "restricted_api_key", "This key can only send.");
    const before = Date.parse("2027-01-01T00:00:00Z");
    const who = await cli(["whoami", "--profile", "work"], { home, api: restricted, now: () => before, tty: true, env: { NO_COLOR: "1" } });
    expect(who.stdout).toMatch(/Expires\s+2027-03-05 10:00 UTC\n/);
    expect(who.stdout).toMatch(/Permission\s+sending_access \(can only send\)\n/);

    // Past the expiry, the API's invalid_api_key becomes "expired", with the way to a new key.
    const invalid = () => apiError(401, "invalid_api_key", "The API key is not valid.", "req_9");
    const after = Date.parse("2027-03-05T10:00:01Z");
    const expired = await cli(["emails", "list", "--profile", "work"], { home, api: invalid, now: () => after });
    expect(expired.code).toBe(3);
    expect(JSON.parse(expired.stderr.trim().split("\n").at(-1)!).error).toMatchObject({
      name: "invalid_api_key",
      message: 'The key of profile "work" expired on 2027-03-05 10:00 UTC.',
      statusCode: 401,
      requestId: "req_9",
    });
    const human = await cli(["whoami", "--profile", "work"], { home, api: invalid, now: () => after, tty: true, env: { NO_COLOR: "1" } });
    expect(human.stderr).toContain("isent login --web --profile work");
    const doctor = await cli(["doctor", "--profile", "work"], {
      home,
      now: () => after,
      api: (call) => (call.headers.authorization ? invalid() : json({ name: "missing_api_key" }, 401)),
    });
    expect(JSON.parse(doctor.stdout).checks).toContainEqual({
      name: "API key",
      status: "fail",
      detail: 'The key of profile "work" expired on 2027-03-05 10:00 UTC.',
      fix: "Run `isent login --web --profile work` again for a new key.",
    });
    // Before the expiry, or with ISENT_API_KEY, invalid_api_key stays what the API said.
    const early = await cli(["emails", "list", "--profile", "work"], { home, api: invalid, now: () => before });
    expect(JSON.parse(early.stderr.trim().split("\n").at(-1)!).error.message).toBe("The API key is not valid.");
    const env = await cli(["emails", "list", "--profile", "work"], { home, api: invalid, now: () => after, env: { ISENT_API_KEY: KEY } });
    expect(JSON.parse(env.stderr.trim().split("\n").at(-1)!).error.message).toBe("The API key is not valid.");

    // A profile saved before permission and expiry were recorded still works.
    const old = config(home);
    old.profiles.legacy = {
      keyPrefix: "is_test_0123",
      mode: "test",
      permission: "full_access",
      teamName: null,
      keyId: null,
      store: "file",
      createdAt: "2026-01-01T00:00:00Z",
    };
    writeFileSync(join(home, "config", "config.json"), JSON.stringify(old));
    const keys = credentials(home);
    keys.profiles.legacy = KEY;
    writeFileSync(join(home, "config", "credentials"), JSON.stringify(keys));
    const legacy = await cli(["whoami", "--profile", "legacy"], { home, api: keysOk, env: { ISENT_BASE_URL: undefined } });
    expect(legacy.code).toBe(0);
    expect(JSON.parse(legacy.stdout)).toMatchObject({ profile: "legacy", permission: "full_access", expiresAt: null });
    const legacyInvalid = await cli(["emails", "list", "--profile", "legacy"], {
      home,
      api: invalid,
      now: () => after,
      env: { ISENT_BASE_URL: undefined },
    });
    expect(JSON.parse(legacyInvalid.stderr.trim().split("\n").at(-1)!).error.message).toBe("The API key is not valid.");
  });

  it("masks keys to the prefix and four characters", () => {
    expect(maskKey("is_live_abcdefghijklmnop")).toBe("is_live_abcd…");
    expect(maskKey("nonsense")).toBe("…");
  });
});

describe("moving a profile between stores", () => {
  /** A macOS keychain that keeps its entries across runs; `broken` makes writes fail, as on a locked keychain. */
  function keychain() {
    const entries = new Map<string, string>();
    const state = { broken: false, deletes: [] as string[] };
    const exec = (call: ExecCall) => {
      const account = call.args[call.args.indexOf("-a") + 1] ?? /-a (\S+)/.exec(call.input ?? "")?.[1] ?? "";
      if (call.args[0] === "-i") {
        if (state.broken) return { code: 1, stdout: "", stderr: "security: keychain is locked" };
        entries.set(/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "", /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") {
        const key = entries.get(account);
        return key ? { code: 0, stdout: `${key}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password") {
        state.deletes.push(account);
        entries.delete(account);
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    return { entries, state, exec };
  }
  const mac = (k: ReturnType<typeof keychain>, env: Record<string, string | undefined> = {}) => ({
    platform: "darwin" as const,
    exec: k.exec,
    api: keysOk,
    env: { ISENT_CREDENTIAL_STORE: undefined, ...env },
  });
  const slotOf = (home: string) => config(home).profiles.default?.credentialAccount as string;
  const fileKey = (home: string, account = slotOf(home)) => {
    try {
      return (account ? credentials(home).profiles[account] : undefined) as string | undefined;
    } catch {
      return undefined;
    }
  };

  it("keychain to file (ISENT_CREDENTIAL_STORE=file): the new key stays, the old keychain entry goes", async () => {
    const home = tempDir();
    const k = keychain();
    await cli(["login"], { home, stdin: KEY, ...mac(k) });
    const oldSlot = slotOf(home);
    expect(k.entries.get(oldSlot)).toBe(KEY);
    const moved = await cli(["login"], { home, stdin: LIVE_KEY, ...mac(k, { ISENT_CREDENTIAL_STORE: "file" }) });
    expect(moved.code).toBe(0);
    expect(config(home).profiles.default.store).toBe("file");
    expect(fileKey(home)).toBe(LIVE_KEY);
    expect(k.entries.has(oldSlot)).toBe(false);
    const who = await cli(["whoami"], { home, ...mac(k) });
    expect(JSON.parse(who.stdout)).toMatchObject({ source: "file", key: maskKey(LIVE_KEY) });
  });

  it("keychain to file because the keychain stopped working: login succeeds and the key is usable", async () => {
    const home = tempDir();
    const k = keychain();
    await cli(["login"], { home, stdin: KEY, ...mac(k) });
    const oldSlot = slotOf(home);
    k.state.broken = true;
    const fallback = await cli(["login"], { home, stdin: LIVE_KEY, ...mac(k) });
    expect(fallback.code).toBe(0);
    expect(fallback.stderr).toContain("The system keychain did not work");
    expect(config(home).profiles.default.store).toBe("file");
    expect(fileKey(home)).toBe(LIVE_KEY);
    expect(k.state.deletes).toEqual([oldSlot]);
    const used = await cli(["emails", "list"], { home, ...mac(k), api: () => json(list([])) });
    expect(used.calls[0]!.headers.authorization).toBe(`Bearer ${LIVE_KEY}`);
  });

  it("file to keychain: the key moves, the file entry goes", async () => {
    const home = tempDir();
    const k = keychain();
    await cli(["login"], { home, stdin: KEY, ...mac(k, { ISENT_CREDENTIAL_STORE: "file" }) });
    const oldSlot = slotOf(home);
    expect(fileKey(home, oldSlot)).toBe(KEY);
    const moved = await cli(["login"], { home, stdin: LIVE_KEY, ...mac(k) });
    expect(moved.code).toBe(0);
    expect(config(home).profiles.default.store).toBe("macos-keychain");
    expect(k.entries.get(slotOf(home))).toBe(LIVE_KEY);
    expect(fileKey(home, oldSlot)).toBeUndefined();
  });

  it("logging in again to the same store rotates to a fresh slot and deletes the old slot after switching config", async () => {
    const home = tempDir();
    const k = keychain();
    await cli(["login"], { home, stdin: KEY, ...mac(k) });
    const firstSlot = slotOf(home);
    await cli(["login"], { home, stdin: LIVE_KEY, ...mac(k) });
    const secondSlot = slotOf(home);
    expect(secondSlot).not.toBe(firstSlot);
    expect(k.entries.get(secondSlot)).toBe(LIVE_KEY);
    expect(k.state.deletes).toEqual([firstSlot]);
    const fileHome = tempDir();
    await cli(["login"], { home: fileHome, stdin: KEY, api: keysOk });
    const firstFileSlot = slotOf(fileHome);
    await cli(["login"], { home: fileHome, stdin: LIVE_KEY, api: keysOk });
    expect(fileKey(fileHome)).toBe(LIVE_KEY);
    expect(fileKey(fileHome, firstFileSlot)).toBeUndefined();
  });

  it("logout removes the key from whichever store holds it, and a stale file copy too", async () => {
    const home = tempDir();
    const k = keychain();
    await cli(["login"], { home, stdin: KEY, ...mac(k) });
    // A copy an older version left in the file.
    writeFileSync(join(home, "config", "credentials"), JSON.stringify({ profiles: { default: KEY } }));
    expect((await cli(["logout"], { home, ...mac(k) })).code).toBe(0);
    expect(k.entries.has("default")).toBe(false);
    expect(fileKey(home)).toBeUndefined();

    const fileHome = tempDir();
    await cli(["login"], { home: fileHome, stdin: KEY, ...mac(k, { ISENT_CREDENTIAL_STORE: "file" }) });
    const out = await cli(["logout"], { home: fileHome, ...mac(k) });
    expect(out.code).toBe(0);
    expect(fileKey(fileHome)).toBeUndefined();
  });
});

describe("the API a stored key belongs to", () => {
  const emails = () => json(list([]));
  const lastError = (stderr: string) => JSON.parse(stderr.trim().split("\n").at(-1)!).error;

  it("records the API's origin at login, and sends the stored key only there", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: LIVE_KEY, api: keysOk });
    expect(config(home).profiles.default.apiOrigin).toBe("https://api.test");

    const same = await cli(["emails", "list"], { home, api: emails, env: { ISENT_BASE_URL: "https://api.test/v1/" } });
    expect(same.code).toBe(0);
    expect(same.calls[0]!.headers.authorization).toBe(`Bearer ${LIVE_KEY}`);

    // ISENT_BASE_URL elsewhere (a planted .env, a typo): the stored key is not sent, nothing is.
    const elsewhere = await cli(["emails", "list"], { home, api: emails, env: { ISENT_BASE_URL: "https://evil.test/v1" } });
    expect(elsewhere.code).toBe(3);
    expect(elsewhere.calls).toHaveLength(0);
    expect(lastError(elsewhere.stderr)).toMatchObject({ name: "api_origin_mismatch" });
    expect(lastError(elsewhere.stderr).message).toContain("https://evil.test");
    expect(elsewhere.stderr).not.toContain(LIVE_KEY);
    for (const command of [["whoami"], ["mcp", "install", "--client", "cursor", "--yes"]]) {
      const refused = await cli(command, { home, api: keysOk, env: { ISENT_BASE_URL: "https://evil.test/v1" } });
      expect(refused.code).toBe(3);
      expect(refused.calls).toHaveLength(0);
    }

    // An explicit key for that API is used as given.
    const explicit = await cli(["emails", "list"], {
      home,
      api: emails,
      env: { ISENT_BASE_URL: "https://staging.test/v1", ISENT_API_KEY: KEY },
    });
    expect(explicit.code).toBe(0);
    expect(explicit.calls[0]!.url.origin).toBe("https://staging.test");
    expect(explicit.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("treats a profile saved before origins were recorded as the default API's", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: LIVE_KEY, api: keysOk });
    const saved = config(home);
    delete saved.profiles.default.apiOrigin;
    writeFileSync(join(home, "config", "config.json"), JSON.stringify(saved));

    const usual = await cli(["emails", "list"], { home, api: emails, env: { ISENT_BASE_URL: undefined } });
    expect(usual.code).toBe(0);
    expect(usual.calls[0]!.url.origin).toBe("https://api.isent.dev");
    expect(usual.calls[0]!.headers.authorization).toBe(`Bearer ${LIVE_KEY}`);

    const elsewhere = await cli(["emails", "list"], { home, api: emails });
    expect(elsewhere.code).toBe(3);
    expect(elsewhere.calls).toHaveLength(0);
  });

  it("reports the mismatch as a failed doctor check, without sending the key", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: LIVE_KEY, api: keysOk });
    const result = await cli(["doctor"], { home, api: () => json({}), env: { ISENT_BASE_URL: "https://evil.test/v1" } });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).checks).toContainEqual(expect.objectContaining({ name: "API key", status: "fail" }));
    expect(result.calls.every((c) => c.headers.authorization === undefined)).toBe(true);
  });

  it("says which API a login goes to when it is not the default", async () => {
    const result = await cli(["login"], { tty: true, answers: [KEY], api: keysOk, env: { NO_COLOR: "1" } });
    expect(result.stderr).toContain("Logging in to the API at https://api.test/v1 (ISENT_BASE_URL)");
  });

  it("never falls back to a stale bare profile key when credentialAccount is explicitly set", async () => {
    const home = tempDir();
    await cli(["login"], { home, stdin: KEY, api: keysOk, env: { ISENT_BASE_URL: "https://one.test/v1" } });
    // Simulate a profile switched to two.test with an explicit credentialAccount whose slot was deleted, while the
    // bare "default" slot still holds the old key for one.test.
    const creds = credentials(home);
    creds.profiles.default = KEY;
    writeFileSync(join(home, "config", "credentials"), JSON.stringify(creds));
    const cfg = config(home);
    cfg.profiles.default.apiOrigin = "https://two.test";
    cfg.profiles.default.credentialAccount = "default--0000000000000000";
    writeFileSync(join(home, "config", "config.json"), JSON.stringify(cfg));
    expect(credentials(home).profiles.default).toBe(KEY);

    const who = await cli(["whoami"], { home, api: keysOk, env: { ISENT_BASE_URL: "https://two.test/v1" } });
    expect(who.code).toBe(3);
    expect(who.calls).toHaveLength(0);
    const list = await cli(["emails", "list"], { home, api: keysOk, env: { ISENT_BASE_URL: "https://two.test/v1" } });
    expect(list.code).toBe(3);
    expect(JSON.parse(list.stderr).error.message).toBe('The key for profile "default" is missing from its store.');
    expect(list.calls).toHaveLength(0);
  });
});

describe("ISENT_BASE_URL and ISENT_APP_URL", () => {
  it("must be clean https base URLs (except loopback), and never echo invalid or credential-bearing URLs", async () => {
    for (const url of [
      "http://api.test/v1",
      "ftp://api.test",
      "not a url",
      "http://127.0.0.1.evil.test/v1",
      "http://u_leak:p_leak@evil.test/v1?tok=q_leak#f_leak",
      "https://u_leak:p_leak@api.test/v1?tok=q_leak#f_leak",
      "https://api.test/v1?api_key=q_leak",
      "https://api.test/v1#f_leak",
      "https://api.test/v1?",
      "https://api.test/v1#",
      "https://@api.test/v1",
      "http://@127.0.0.1:4010/v1",
      "http://127.0.0.1:4010/v1?",
      "http://127.0.0.1:4010/v1#",
      "https:///api.test/v1",
      "https://api.test\\v1",
      "https://\tapi.test/v1",
      "\thttps://api.test/v1",
      "https://api.test/v1\n",
      "https://api.test/v1\r\n",
      "not-a-url-with-inline_secret_leak",
    ]) {
      const result = await cli(["emails", "list"], { api: keysOk, env: { ISENT_API_KEY: KEY, ISENT_BASE_URL: url } });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
      expect(result.stderr).toContain("ISENT_BASE_URL");
      for (const secret of ["u_leak", "p_leak", "q_leak", "f_leak", "inline_secret_leak"]) {
        expect(result.stderr).not.toContain(secret);
        expect(result.stdout).not.toContain(secret);
      }
    }
    for (const url of ["http://127.0.0.1:4010", "http://localhost:4010/v1", "http://[::1]:4010", "https://api.test/v1"]) {
      const result = await cli(["emails", "list"], { api: keysOk, env: { ISENT_API_KEY: KEY, ISENT_BASE_URL: url } });
      expect(result.code).toBe(0);
      expect(result.calls).toHaveLength(1);
    }
    for (const appBad of [
      "http://app.test",
      "http://u_app:p_app@app.test?code=q_app#f_app",
      "https://u_app:p_app@app.test?code=q_app#f_app",
      "https://app.test?",
      "https://app.test#",
      "https://@app.test",
      "bad-app-url-secret_app_tok",
    ]) {
      const app = await cli(["login", "--web", "--no-browser"], { api: keysOk, env: { ISENT_APP_URL: appBad } });
      expect(app.code).toBe(2);
      expect(app.calls).toHaveLength(0);
      expect(app.stderr).toContain("ISENT_APP_URL");
      for (const secret of ["u_app", "p_app", "q_app", "f_app", "secret_app_tok"]) {
        expect(app.stderr).not.toContain(secret);
        expect(app.stdout).not.toContain(secret);
      }
    }
  });
});

describe("system programs", () => {
  it("run by absolute path: Windows from %SystemRoot%, never a bare name", async () => {
    const exec = () => ({ code: 0, stdout: "", stderr: "" });
    const windows = await cli(["login", "--web", "--no-browser"], {
      platform: "win32",
      exec,
      env: { ISENT_CREDENTIAL_STORE: undefined, SystemRoot: "D:\\Win" },
      api: (call) =>
        call.url.pathname === "/api/cli/device"
          ? json({ device_code: "d", user_code: "U", verification_uri: "https://app.test/cli/authorize", expires_in: 60 })
          : json({ api_key: LIVE_KEY, key_id: "k", team_name: "T" }),
    });
    expect(windows.execs.map((e) => e.command)).toContain("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    // A relative SystemRoot is not trusted.
    const relativeRoot = await cli(["whoami"], { platform: "win32", exec, env: { ISENT_CREDENTIAL_STORE: undefined, SystemRoot: "Win" } });
    for (const call of relativeRoot.execs) expect(call.command).toMatch(/^C:\\Windows\\System32\\/);
  });

  it("on Linux come from absolute PATH entries only: never the current folder or a relative entry", async () => {
    const localBin = mkdtempSync(join(process.cwd(), ".isent-rel-bin-"));
    try {
      for (const name of ["secret-tool", "xdg-open"]) {
        writeFileSync(join(localBin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      // These relative entries all lead to `localBin` from the test's working folder, and are skipped.
      const relativeEntry = relative(process.cwd(), localBin);
      const exec = () => ({ code: 0, stdout: "", stderr: "" });
      const env = { ISENT_CREDENTIAL_STORE: undefined, PATH: `.::${relativeEntry}:./${relativeEntry}` };
      const result = await cli(["login"], { stdin: KEY, api: keysOk, exec, env });
      expect(result.code).toBe(0);
      expect(result.execs).toHaveLength(0);
      // The keychain tool was not found, so the key went to the credentials file.
      expect(JSON.parse(result.stdout).store).toBe("file");
      const absolute = await cli(["login"], { stdin: KEY, api: keysOk, exec, env: { ...env, PATH: `${env.PATH}:${localBin}` } });
      expect(absolute.execs[0]!.command).toBe(join(localBin, "secret-tool"));
    } finally {
      rmSync(localBin, { recursive: true, force: true });
    }
  });
});

describe("withConfigLock ownership", () => {
  it("never breaks an active live owner's lock even past stale age, and serializes concurrent dead-owner recovery", async () => {
    const home = tempDir();
    const { ctx } = testContext({ home });
    const lockDir = join(home, "config", ".config.lock");
    let ownerActive = false;
    let overlapped = false;
    let secondRun: Promise<string> | undefined;

    const first = await withConfigLock(ctx, async () => {
      ownerActive = true;
      const past = new Date(Date.now() - 60_000);
      for (const entry of readdirSync(lockDir)) {
        utimesSync(join(lockDir, entry), past, past);
      }
      utimesSync(lockDir, past, past);
      secondRun = withConfigLock(ctx, async () => {
        if (ownerActive) overlapped = true;
        return "second";
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      ownerActive = false;
      return "first";
    });

    expect(first).toBe("first");
    expect(await secondRun).toBe("second");
    expect(overlapped).toBe(false);
    expect(existsSync(lockDir)).toBe(false);

    // Dead-owner stale lock recovery across 4 concurrent contenders: never overlaps, and delayed unlink of a dead token
    // file cannot evict a replacement owner's uniquely named owner.<token>.json.
    const deadToken = `2147483646-${"d".repeat(32)}`;
    const deadOwnerFile = join(lockDir, `owner.${deadToken}.json`);
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(deadOwnerFile, `${JSON.stringify({ pid: 2_147_483_646, token: deadToken })}\n`, { mode: 0o600 });
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(deadOwnerFile, staleDate, staleDate);
    utimesSync(lockDir, staleDate, staleDate);

    let activeCount = 0;
    let maxActive = 0;
    const results = await Promise.all(
      [1, 2, 3, 4].map((id) =>
        withConfigLock(ctx, async () => {
          activeCount += 1;
          if (activeCount > maxActive) maxActive = activeCount;
          // Simulate a delayed recovery contender executing its stale unlink + rmdir while a live owner holds the lock:
          try {
            unlinkSync(deadOwnerFile);
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 25));
          expect(readdirSync(lockDir).some((name) => name.startsWith("owner.") && name.endsWith(".json"))).toBe(true);
          activeCount -= 1;
          return `contender-${id}`;
        }),
      ),
    );
    expect(results).toHaveLength(4);
    expect(maxActive).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("secures and verifies Windows DACL by exact user SID + Administrators SID in SDDL before writing secret bytes", async () => {
    const aliceSid = "S-1-5-21-111111111-222222222-333333333-1001";
    const mallorySid = "S-1-5-21-111111111-222222222-333333333-1002";
    const dir = join(tempDir(), "isent");
    const target = join(dir, "credentials");
    const sizesAtAclTime: number[] = [];
    const grantedArgs: string[][] = [];
    await writePrivateFile(target, "is_live_secret_payload", {
      platform: "win32",
      resolveUserSid: async () => aliceSid,
      runAcl: async (_bin, args) => {
        const inspected = args[0]!;
        const st = statSync(inspected);
        if (st.isFile()) {
          sizesAtAclTime.push(st.size);
          grantedArgs.push([...args]);
        }
        return "";
      },
      readAclSddl: async (inspected) => {
        const st = statSync(inspected);
        if (st.isFile()) sizesAtAclTime.push(st.size);
        return `${inspected.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;${aliceSid})\r\n`;
      },
    });
    expect(windowsSystemExecutable("whoami.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\whoami.exe");
    expect(windowsSystemExecutable("icacls.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\icacls.exe");
    expect(windowsSystemExecutable("icacls.exe", { SystemRoot: "Win" })).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(windowsSystemExecutable("icacls.exe", { SystemRoot: "\\\\attacker\\share" })).toBe("C:\\Windows\\System32\\icacls.exe");
    const seenBins: string[] = [];
    const aclFile = join(tempDir(), "acl-target");
    writeFileSync(aclFile, "", { mode: 0o600 });
    await tightenWindowsAcl(aclFile, {
      platform: "win32",
      env: { SystemRoot: "D:\\Win" },
      resolveUserSid: async () => aliceSid,
      runAcl: async (bin) => {
        seenBins.push(bin);
        return "";
      },
      readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;${aliceSid})\r\n`,
    });
    expect(seenBins).toEqual(["D:\\Win\\System32\\icacls.exe"]);
    expect(sizesAtAclTime).toEqual([0, 0]);
    expect(grantedArgs[0]).toContain(`*${aliceSid}:(F)`);
    expect(grantedArgs[0]).toContain("*S-1-5-32-544:(F)");
    expect(readFileSync(target, "utf8")).toBe("is_live_secret_payload");

    const failedTarget = join(tempDir(), "credentials");
    await expect(
      writePrivateFile(failedTarget, "is_live_never_written", {
        platform: "win32",
        resolveUserSid: async () => "",
      }),
    ).rejects.toThrow(/Could not determine a valid Windows user SID/);
    expect(existsSync(failedTarget)).toBe(false);

    await expect(
      writePrivateFile(failedTarget, "is_live_never_written", {
        platform: "win32",
        resolveUserSid: async () => aliceSid,
        runAcl: async () => {
          throw new Error("icacls denied");
        },
      }),
    ).rejects.toThrow(/Could not set a private Windows ACL/);
    expect(existsSync(failedTarget)).toBe(false);

    // Fails closed if SDDL is missing SE_DACL_PROTECTED ('P'), retains INHERITED_ACE ('ID'), includes any non-Admins second SID,
    // includes Everyone/Users/Authenticated Users, or omits the exact current-user SID.
    const badSddls = [
      "",
      `D:AI(A;;FA;;;BA)(A;;FA;;;${aliceSid})`, // missing 'P' (unprotected DACL)
      `D:PAI(A;ID;FA;;;BA)(A;;FA;;;${aliceSid})`, // inherited 'ID' ACE
      `D:PAI(A;;FA;;;WD)(A;;FA;;;${aliceSid})`, // Everyone (WD)
      `D:PAI(A;;FA;;;S-1-1-0)(A;;FA;;;${aliceSid})`, // Everyone SID
      `D:PAI(A;;FA;;;BU)(A;;FA;;;${aliceSid})`, // BUILTIN\Users (BU)
      `D:PAI(A;;FA;;;S-1-5-32-545)(A;;FA;;;${aliceSid})`, // BUILTIN\Users SID
      `D:PAI(A;;FA;;;AU)(A;;FA;;;${aliceSid})`, // Authenticated Users (AU)
      `D:PAI(A;;FA;;;${mallorySid})(A;;FA;;;${aliceSid})`, // unverified second trustee SID
      "D:PAI(A;;FA;;;BA)", // missing current-user SID
      `D:PAI(A;;FA;;;${aliceSid})`, // missing Administrators SID
      `D:PAI(A;;FA;;;${aliceSid})(A;;FA;;;${aliceSid})`, // duplicate trustee SID
      `D:PAI(A;;FA;;;BA)(A;;FA;;;${aliceSid})(A;;FA;;;${mallorySid})`, // > 2 ACEs
      `D:PAI(A;OICI;FA;;;BA)(A;;FA;;;${aliceSid})`, // unexpected container inheritance flags on file ACE
      `D:PAI(A;;0x1f01ff;;;BA)(A;;FA;;;${aliceSid})`, // non-canonical rights encoding
    ];
    for (const sddl of badSddls) {
      const candidate = join(tempDir(), "credentials");
      await expect(
        writePrivateFile(candidate, "is_live_never_written", {
          platform: "win32",
          resolveUserSid: async () => aliceSid,
          runAcl: async () => "",
          readAclSddl: async (p) => (sddl ? `${p.split(/[\\/]/).pop()}\r\n${sddl}\r\n` : ""),
        }),
      ).rejects.toThrow(/Could not set a private Windows ACL/);
      expect(existsSync(candidate)).toBe(false);
    }
  });

  it("validates every entry in .config.lock before unlinking any confirmed-dead owner file", async () => {
    const home = tempDir();
    const { ctx } = testContext({ home });
    const lockDir = join(home, "config", ".config.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const deadToken = `2147483646-${"a".repeat(32)}`;
    const deadOwnerFile = join(lockDir, `owner.${deadToken}.json`);
    const unknownSibling = join(lockDir, "unexpected.tmp");
    writeFileSync(deadOwnerFile, `${JSON.stringify({ pid: 2_147_483_646, token: deadToken })}\n`, { mode: 0o600 });
    writeFileSync(unknownSibling, "pending\n", { mode: 0o600 });
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(deadOwnerFile, staleDate, staleDate);
    utimesSync(unknownSibling, staleDate, staleDate);
    utimesSync(lockDir, staleDate, staleDate);

    // Wait briefly so at least one stale-recovery pass inspects the mixed directory, then remove unknownSibling so lock succeeds.
    const remover = setTimeout(() => {
      // Before unknownSibling is removed, deadOwnerFile must NOT have been partially unlinked!
      expect(existsSync(deadOwnerFile)).toBe(true);
      unlinkSync(unknownSibling);
    }, 90);
    try {
      const res = await withConfigLock(ctx, async () => "ok");
      expect(res).toBe("ok");
    } finally {
      clearTimeout(remover);
    }
    expect(existsSync(lockDir)).toBe(false);
  });

  it("preserves config/credentials on non-ENOENT I/O errors and fails logout when credential deletion fails", async () => {
    // 1. Non-ENOENT read error on config.json (e.g. EISDIR) must fail instead of treating profiles as empty.
    const badCfgHome = tempDir();
    mkdirSync(join(badCfgHome, "config", "config.json"), { recursive: true });
    const badCfgLogin = await cli(["login"], { home: badCfgHome, stdin: KEY, api: keysOk });
    expect(badCfgLogin.code).toBe(1);
    expect(badCfgLogin.stderr).toContain("Could not read");

    // 2. Corrupted or non-ENOENT credentials file must fail instead of overwriting sibling credentials.
    const badCredHome = tempDir();
    mkdirSync(join(badCredHome, "config"), { recursive: true });
    writeFileSync(join(badCredHome, "config", "credentials"), "{corrupt-json", { mode: 0o600 });
    const badCredLogin = await cli(["login"], { home: badCredHome, stdin: KEY, api: keysOk });
    expect(badCredLogin.code).toBe(1);
    expect(badCredLogin.stderr).toContain("is not valid JSON");
    expect(readFileSync(join(badCredHome, "config", "credentials"), "utf8")).toBe("{corrupt-json");

    // 3. Logout must propagate deletion failure and leave config.json intact when keychain refuses deletion.
    const logoutHome = tempDir();
    let stored = "";
    let failDelete = false;
    const exec = (call: ExecCall) => {
      if (call.args[0] === "-i") {
        stored = /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") {
        return stored ? { code: 0, stdout: `${stored}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password" && failDelete) {
        return { code: 1, stdout: "", stderr: "security: keychain is locked" };
      }
      stored = "";
      return { code: 0, stdout: "", stderr: "" };
    };
    const env = { ISENT_CREDENTIAL_STORE: undefined };
    expect((await cli(["login"], { home: logoutHome, stdin: KEY, api: keysOk, platform: "darwin", exec, env })).code).toBe(0);
    failDelete = true;
    const failedLogout = await cli(["logout"], { home: logoutHome, platform: "darwin", exec, env });
    expect(failedLogout.code).toBe(1);
    expect(failedLogout.stderr).toContain("Could not remove the stored key");
    expect(config(logoutHome).profiles.default).toBeDefined();

    // 4. Linux logout deletes strictly the profile's recorded slot (never calling secret-tool clear on the bare profile name).
    const linuxHome = tempDir();
    const bin = fakeBin("secret-tool");
    const linuxStore = new Map<string, string>();
    const clearAccounts: string[] = [];
    const linuxExec = (call: ExecCall) => {
      const account = call.args[call.args.indexOf("account") + 1] ?? "";
      if (call.args[0] === "store") {
        linuxStore.set(account, call.input ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "lookup") {
        const val = linuxStore.get(account);
        return val ? { code: 0, stdout: val, stderr: "" } : { code: 1, stdout: "", stderr: "" };
      }
      if (call.args[0] === "clear") {
        clearAccounts.push(account);
        const existed = linuxStore.delete(account);
        // GNOME libsecret's secret-tool clear exits 1 when 0 items matched.
        return { code: existed ? 0 : 1, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const linuxEnv = { ISENT_CREDENTIAL_STORE: undefined, PATH: bin };
    expect(
      (await cli(["login"], { home: linuxHome, stdin: KEY, api: keysOk, platform: "linux", exec: linuxExec, env: linuxEnv })).code,
    ).toBe(0);
    const linuxSlot = config(linuxHome).profiles.default.credentialAccount;
    const linuxOut = await cli(["logout"], { home: linuxHome, platform: "linux", exec: linuxExec, env: linuxEnv });
    expect(linuxOut.code).toBe(0);
    expect(clearAccounts).toEqual([linuxSlot]);
    expect(config(linuxHome).profiles).toEqual({});

    // If secret-tool lookup terminates by signal or returns an unexpected exit code after clear exits 1, logout fails closed.
    expect(
      (await cli(["login"], { home: linuxHome, stdin: KEY, api: keysOk, platform: "linux", exec: linuxExec, env: linuxEnv })).code,
    ).toBe(0);
    const signaledExec = (call: ExecCall) => {
      if (call.args[0] === "clear") return { code: 1, stdout: "", stderr: "" };
      if (call.args[0] === "lookup") return { code: 1, stdout: "", stderr: "", signal: "SIGTERM" as const };
      return linuxExec(call);
    };
    const signaledOut = await cli(["logout"], { home: linuxHome, platform: "linux", exec: signaledExec, env: linuxEnv });
    expect(signaledOut.code).toBe(1);
    expect(config(linuxHome).profiles.default).toBeDefined();

    // 5. Persisted credentialAccount validation: loadConfig rejects cross-profile or injected slot strings.
    for (const badSlot of ["work--0123456789abcdef", "default--';calc", "default--short", "__proto__", 42]) {
      const badHome = tempDir();
      await cli(["login"], { home: badHome, stdin: KEY, api: keysOk });
      const tampered = config(badHome);
      tampered.profiles.default.credentialAccount = badSlot;
      writeFileSync(join(badHome, "config", "config.json"), JSON.stringify(tampered));
      const attempt = await cli(["whoami"], { home: badHome, api: keysOk });
      expect(attempt.code).toBe(1);
      expect(attempt.stderr).toContain("is not valid JSON");
    }

    // 6. Partial keychain write (store.set succeeds, read-back fails): cleans up the keychain slot before file fallback,
    // and fails closed if cleanup itself fails.
    const partialHome = tempDir();
    const partialKeychain = new Map<string, string>();
    const deletedPartial: string[] = [];
    const partialExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        partialKeychain.set(acct, /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") return { code: 44, stdout: "", stderr: "" };
      if (call.args[0] === "delete-generic-password") {
        deletedPartial.push(acct);
        partialKeychain.delete(acct);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const partialLogin = await cli(["login"], {
      home: partialHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: partialExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(partialLogin.code).toBe(0);
    expect(config(partialHome).profiles.default.store).toBe("file");
    expect(partialKeychain.size).toBe(0);
    expect(deletedPartial).toHaveLength(1);

    const stuckHome = tempDir();
    const stuckExec = (call: ExecCall) => {
      if (call.args[0] === "-i") return { code: 0, stdout: "", stderr: "" };
      if (call.args[0] === "find-generic-password") return { code: 44, stdout: "", stderr: "" };
      if (call.args[0] === "delete-generic-password") return { code: 1, stdout: "", stderr: "keychain locked" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const stuckLogin = await cli(["login"], {
      home: stuckHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: stuckExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(stuckLogin.code).toBe(1);
    expect(existsSync(join(stuckHome, "config", "config.json"))).toBe(false);

    // 7. Synchronous spawn throws (e.g. NUL byte in command path) preserve errorCode instead of dropping it.
    const syncSpawnError = await realExec("bad\0cmd", []);
    expect(syncSpawnError.code).toBe(1);
    expect(syncSpawnError.errorCode).toBeTruthy();

    // 8. Profile names forbid `--` (preventing legacy bare-slot collision with generated `<profile>--<16hex>` slots),
    // loadConfig rejects duplicate effective credential slots, and login surfaces cleanup errors instead of discarding them.
    const doubleDash = await cli(["login", "--profile", "default--0123456789abcdef"], { home: tempDir(), stdin: KEY, api: keysOk });
    expect(doubleDash.code).toBe(2);

    const dupSlotHome = tempDir();
    await cli(["login"], { home: dupSlotHome, stdin: KEY, api: keysOk });
    await cli(["login", "--profile", "work"], { home: dupSlotHome, stdin: LIVE_KEY, api: keysOk });
    const dupCfg = config(dupSlotHome);
    dupCfg.profiles.work.credentialAccount = dupCfg.profiles.default.credentialAccount;
    writeFileSync(join(dupSlotHome, "config", "config.json"), JSON.stringify(dupCfg));
    const dupAttempt = await cli(["whoami"], { home: dupSlotHome, api: keysOk });
    expect(dupAttempt.code).toBe(1);
    expect(dupAttempt.stderr).toContain("is not valid JSON");

    // Windows Credential Manager generic target names are case-insensitive: legacy profiles differing only by case
    // (or tampered modern slots differing only by case) on windows-credential-manager are rejected BEFORE any lookup or deletion.
    const winCaseHome = tempDir();
    mkdirSync(join(winCaseHome, "config"), { recursive: true });
    writeFileSync(
      join(winCaseHome, "config", "config.json"),
      JSON.stringify({
        activeProfile: "Work",
        profiles: {
          Work: {
            keyPrefix: "is_test_0123",
            mode: "test",
            permission: "full_access",
            teamName: null,
            keyId: null,
            store: "windows-credential-manager",
            createdAt: "2026-01-01T00:00:00Z",
            apiOrigin: "https://one.test",
          },
          work: {
            keyPrefix: "is_live_abcd",
            mode: "live",
            permission: "full_access",
            teamName: null,
            keyId: null,
            store: "windows-credential-manager",
            createdAt: "2026-01-01T00:00:00Z",
            apiOrigin: "https://two.test",
          },
        },
      }),
    );
    const winLookup = await cli(["whoami", "--profile", "work"], {
      home: winCaseHome,
      platform: "win32",
      api: keysOk,
      exec: () => ({ code: 0, stdout: LIVE_KEY, stderr: "" }),
      env: { ISENT_CREDENTIAL_STORE: undefined, ISENT_BASE_URL: "https://two.test/v1" },
    });
    expect(winLookup.code).toBe(1);
    expect(winLookup.stderr).toContain("is not valid JSON");
    expect(winLookup.execs).toHaveLength(0);
    expect(winLookup.calls).toHaveLength(0);

    const winLogout = await cli(["logout", "--profile", "work"], {
      home: winCaseHome,
      platform: "win32",
      api: keysOk,
      exec: () => ({ code: 0, stdout: "", stderr: "" }),
      env: { ISENT_CREDENTIAL_STORE: undefined, ISENT_BASE_URL: "https://two.test/v1" },
    });
    expect(winLogout.code).toBe(1);
    expect(winLogout.stderr).toContain("is not valid JSON");
    expect(winLogout.execs).toHaveLength(0);

    // Modern logins on Windows for profiles differing only by case allocate distinct 64-bit random suffixes and stay isolated.
    const winModernHome = tempDir();
    const winCreds = new Map<string, string>();
    const winExec = (call: ExecCall) => {
      const target = (call.env?.ISENT_CREDENTIAL_TARGET ?? "").toLowerCase();
      if (call.input !== undefined) {
        winCreds.set(target, call.input);
        return { code: 0, stdout: "", stderr: "" };
      }
      const val = winCreds.get(target);
      return val ? { code: 0, stdout: val, stderr: "" } : { code: 44, stdout: "", stderr: "" };
    };
    expect(
      (
        await cli(["login", "--profile", "Work"], {
          home: winModernHome,
          platform: "win32",
          stdin: KEY,
          api: keysOk,
          exec: winExec,
          env: { ISENT_CREDENTIAL_STORE: undefined, ISENT_BASE_URL: "https://one.test/v1" },
        })
      ).code,
    ).toBe(0);
    expect(
      (
        await cli(["login", "--profile", "work"], {
          home: winModernHome,
          platform: "win32",
          stdin: LIVE_KEY,
          api: keysOk,
          exec: winExec,
          env: { ISENT_CREDENTIAL_STORE: undefined, ISENT_BASE_URL: "https://two.test/v1" },
        })
      ).code,
    ).toBe(0);
    expect(winCreds.size).toBe(2);

    // Replacing a previous keychain slot whose deletion fails emits an actionable warning naming the slot and `isent keys delete`.
    const warnCleanupHome = tempDir();
    const warnKeychain = new Map<string, string>();
    let failOldSlotDelete = false;
    const warnExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        warnKeychain.set(acct, /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") {
        const val = warnKeychain.get(acct);
        return val ? { code: 0, stdout: `${val}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password" && failOldSlotDelete) {
        return { code: 1, stdout: "", stderr: "keychain delete denied" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    await cli(["login"], {
      home: warnCleanupHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: warnExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    const oldWarnSlot = config(warnCleanupHome).profiles.default.credentialAccount as string;
    failOldSlotDelete = true;
    const relogin = await cli(["login"], {
      home: warnCleanupHome,
      stdin: LIVE_KEY,
      api: keysOk,
      platform: "darwin",
      exec: warnExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(relogin.code).toBe(0);
    expect(relogin.stderr).toContain(oldWarnSlot);
    expect(relogin.stderr).toContain("isent keys delete");

    // If saveConfig fails and rolling back the newly stored keychain entry also fails, login reports both failures and the slot.
    const rollbackFailHome = tempDir();
    await cli(["login"], { home: rollbackFailHome, stdin: KEY, api: keysOk });
    const savedCfgJson = readFileSync(join(rollbackFailHome, "config", "config.json"), "utf8");
    let readsCount = 0;
    const rollbackExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        warnKeychain.set(acct, /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        // Sabotage config.json as a directory right after keychain write so loadConfig succeeded earlier and saveConfig fails now.
        unlinkSync(join(rollbackFailHome, "config", "config.json"));
        mkdirSync(join(rollbackFailHome, "config", "config.json"));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") {
        readsCount += 1;
        const val = warnKeychain.get(acct);
        return val ? { code: 0, stdout: `${val}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password") {
        return { code: 1, stdout: "", stderr: "rollback delete denied" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const rollbackRes = await cli(["login"], {
      home: rollbackFailHome,
      stdin: LIVE_KEY,
      api: keysOk,
      platform: "darwin",
      exec: rollbackExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(readsCount).toBeGreaterThan(0);
    expect(rollbackRes.code).toBe(1);
    expect(rollbackRes.stderr).toContain("Rollback also failed to remove the newly written key");
    expect(rollbackRes.stderr).toContain("rollback delete denied");
    expect(savedCfgJson).toBeTruthy();

    // Re-login clears any displaced file-fallback copy of previousAccount as well as its recorded keychain slot.
    const fallbackCopyHome = tempDir();
    const okKeychain = new Map<string, string>();
    const okMacExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        okKeychain.set(acct, /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (call.args[0] === "find-generic-password") {
        const val = okKeychain.get(acct);
        return val ? { code: 0, stdout: `${val}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password") {
        okKeychain.delete(acct);
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    await cli(["login"], {
      home: fallbackCopyHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: okMacExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    const firstSlot = config(fallbackCopyHome).profiles.default.credentialAccount as string;
    await writePrivateFile(join(fallbackCopyHome, "config", "credentials"), JSON.stringify({ profiles: { [firstSlot]: KEY } }));
    await cli(["login"], {
      home: fallbackCopyHome,
      stdin: LIVE_KEY,
      api: keysOk,
      platform: "darwin",
      exec: okMacExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(okKeychain.has(firstSlot)).toBe(false);
    expect(credentials(fallbackCopyHome).profiles[firstSlot]).toBeUndefined();

    // Shared parent directory on Windows (e.g. %APPDATA%\Claude): writePrivateFile creates both the staging directory and
    // temporary file with protected creation-time DACL SDDL before tightening/verifying or writing any secret bytes.
    const psArgs = windowsProtectedCreateCommand();
    expect(psArgs.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
    const decodedPs = Buffer.from(psArgs[5]!, "base64").toString("utf16le");
    expect(decodedPs).toContain("ConvertStringSecurityDescriptorToSecurityDescriptorW");
    expect(decodedPs).toContain("CreateDirectoryW(path, ref sa)");
    expect(decodedPs).toContain("CreateFileW(path, 0x40000000u, 0u, ref sa, 1u, 0x00200080u, IntPtr.Zero)");
    expect(decodedPs).toContain("$env:ISENT_PRIV_PATH, $env:ISENT_PRIV_KIND, $env:ISENT_PRIV_SDDL");

    const sharedDir = join(tempDir(), "Claude");
    const sharedTarget = join(sharedDir, "claude_desktop_config.json");
    const aliceSid = "S-1-5-21-111111111-222222222-333333333-1001";
    const createdProtected: Array<{ kind: string; sddl: string }> = [];
    const aclOrder: string[] = [];
    await writePrivateFile(sharedTarget, '{"mcpServers":{}}\n', {
      platform: "win32",
      resolveUserSid: async () => aliceSid,
      createProtectedObject: async (objPath, kind, sddl) => {
        createdProtected.push({ kind, sddl });
        if (kind === "dir") mkdirSync(objPath, { mode: 0o700 });
        else writeFileSync(objPath, "", { mode: 0o600 });
      },
      runAcl: async (_bin, args) => {
        const inspected = args[0]!;
        const st = statSync(inspected);
        aclOrder.push(st.isDirectory() ? "stage-dir" : `file:${st.size}`);
        return "";
      },
      readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;${aliceSid})\r\n`,
    });
    expect(createdProtected).toEqual([
      { kind: "dir", sddl: `D:P(A;;FA;;;BA)(A;;FA;;;${aliceSid})` },
      { kind: "file", sddl: `D:P(A;;FA;;;BA)(A;;FA;;;${aliceSid})` },
    ]);
    expect(aclOrder).toEqual(["stage-dir", "file:0"]);
    expect(readdirSync(sharedDir)).toEqual(["claude_desktop_config.json"]);

    // Uncertain keychain helper failure: if `store.set` commits the key and then exits non-zero / times out, saveKey probes
    // and deletes the orphaned keychain slot before recording `store: "file"` (and fails closed if cleanup fails).
    const uncertainHome = tempDir();
    const ghostKeychain = new Map<string, string>();
    const uncertainExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        ghostKeychain.set(acct, /-w (\S+)\n$/.exec(call.input ?? "")?.[1] ?? "");
        return { code: 1, signal: "SIGTERM" as NodeJS.Signals, stdout: "", stderr: "helper timed out after committing" };
      }
      if (call.args[0] === "find-generic-password") {
        const val = ghostKeychain.get(acct);
        return val ? { code: 0, stdout: `${val}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password") {
        ghostKeychain.delete(acct);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const uncertainLogin = await cli(["login"], {
      home: uncertainHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: uncertainExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(uncertainLogin.code).toBe(0);
    expect(config(uncertainHome).profiles.default.store).toBe("file");
    expect(ghostKeychain.size).toBe(0);

    const unrecoverableHome = tempDir();
    const unrecoverableKeychain = new Map<string, string>();
    const unrecoverableExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        unrecoverableKeychain.set(acct, KEY);
        return { code: 1, stdout: "", stderr: "ambiguous write failure" };
      }
      if (call.args[0] === "find-generic-password") {
        return { code: 1, stdout: "", stderr: "keychain locked" };
      }
      if (call.args[0] === "delete-generic-password") {
        return { code: 1, stdout: "", stderr: "delete blocked" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const unrecoverableLogin = await cli(["login"], {
      home: unrecoverableHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: unrecoverableExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(unrecoverableLogin.code).toBe(1);
    expect(unrecoverableLogin.stderr).toContain("Could not verify or reconcile the saved key");
    expect(existsSync(join(unrecoverableHome, "config", "credentials"))).toBe(false);

    // Post-write missing helper (`wroteSystemStore = true`, then readback returns `errorCode: "ENOENT"`): must NOT skip
    // reconciliation or silently record `store: "file"` over a live keychain entry — fails closed with CliError.
    const lostHelperHome = tempDir();
    const lostHelperKeychain = new Map<string, string>();
    const lostHelperExec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        lostHelperKeychain.set(acct, KEY);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 127, errorCode: "ENOENT", stdout: "", stderr: "security disappeared" };
    };
    const lostHelperLogin = await cli(["login"], {
      home: lostHelperHome,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: lostHelperExec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(lostHelperLogin.code).toBe(1);
    expect(lostHelperLogin.stderr).toContain("Could not verify or reconcile the saved key");
    expect(existsSync(join(lostHelperHome, "config", "credentials"))).toBe(false);

    // A helper that actually spawned and exited `127` (without spawn `ENOENT`) after committing the write is reconciled and
    // cleaned up before falling back to `file`.
    const exit127Home = tempDir();
    const exit127Keychain = new Map<string, string>();
    const exit127Exec = (call: ExecCall) => {
      const idx = call.args.indexOf("-a");
      const acct = idx >= 0 ? (call.args[idx + 1] ?? "") : (/-a (\S+)/.exec(call.input ?? "")?.[1] ?? "");
      if (call.args[0] === "-i") {
        exit127Keychain.set(acct, KEY);
        return { code: 127, stdout: "", stderr: "subcommand returned 127" };
      }
      if (call.args[0] === "find-generic-password") {
        const val = exit127Keychain.get(acct);
        return val ? { code: 0, stdout: `${val}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
      }
      if (call.args[0] === "delete-generic-password") {
        exit127Keychain.delete(acct);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const exit127Login = await cli(["login"], {
      home: exit127Home,
      stdin: KEY,
      api: keysOk,
      platform: "darwin",
      exec: exit127Exec,
      env: { ISENT_CREDENTIAL_STORE: undefined },
    });
    expect(exit127Login.code).toBe(0);
    expect(config(exit127Home).profiles.default.store).toBe("file");
    expect(exit127Keychain.size).toBe(0);

    // Windows Credential Manager C# Read() returns null ONLY for ERROR_NOT_FOUND (1168), throwing Win32Exception on other
    // Win32 read errors so saveKey never mistakes a failed CredReadW lookup for confirmed absence.
    const winGetArgs = windowsCredentialCommand("get", "default");
    const decodedWinGet = Buffer.from(winGetArgs[5]!, "base64").toString("utf16le");
    expect(decodedWinGet).toContain("int err = Marshal.GetLastWin32Error();");
    expect(decodedWinGet).toContain("if (err == 1168) return null;");
    expect(decodedWinGet).toContain("throw new System.ComponentModel.Win32Exception(err);");

    // Windows DACL `LA` alias expansion distinguishes a domain Administrator SID (`S-1-5-21-222-500`) from the local machine's
    // built-in Administrator SID (`S-1-5-21-111-500`), rejecting a mismatch and accepting an exact expanded match.
    const laDir = tempDir();
    const laFile = join(laDir, "la-check.json");
    writeFileSync(laFile, "{}", { mode: 0o600 });
    const domainAdminSid = "S-1-5-21-222222222-333333333-444444444-500";
    const localMachineAdminSid = "S-1-5-21-111111111-333333333-444444444-500";
    await expect(
      tightenWindowsAcl(laFile, {
        platform: "win32",
        resolveUserSid: async () => domainAdminSid,
        runAcl: async () => "",
        readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;LA)\r\n`,
        expandSddlSids: async () => `D:PAI(A;;FA;;;S-1-5-32-544)(A;;FA;;;${localMachineAdminSid})`,
      }),
    ).rejects.toThrow("unauthorized trustee SID");
    await expect(
      tightenWindowsAcl(laFile, {
        platform: "win32",
        resolveUserSid: async () => localMachineAdminSid,
        runAcl: async () => "",
        readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;LA)\r\n`,
        expandSddlSids: async () => `D:PAI(A;;FA;;;S-1-5-32-544)(A;;FA;;;${localMachineAdminSid})`,
      }),
    ).resolves.toBeUndefined();

    // Stale lock recovery cross-checks the PID embedded in `owner.<pid>-<hex>.json` against the JSON `pid` field and
    // refuses to unlink a malformed mismatched token file.
    const mismatchLockHome = tempDir();
    const { ctx: mismatchCtx } = testContext({ home: mismatchLockHome });
    const mismatchLockDir = join(mismatchLockHome, "config", ".config.lock");
    mkdirSync(mismatchLockDir, { recursive: true, mode: 0o700 });
    const mismatchToken = `2147483645-${"a".repeat(32)}`;
    const mismatchOwnerPath = join(mismatchLockDir, `owner.${mismatchToken}.json`);
    writeFileSync(mismatchOwnerPath, JSON.stringify({ pid: 2_147_483_646, token: mismatchToken }), { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    utimesSync(mismatchOwnerPath, past, past);
    utimesSync(mismatchLockDir, past, past);
    const mismatchCleaner = setTimeout(() => {
      expect(existsSync(mismatchOwnerPath)).toBe(true);
      unlinkSync(mismatchOwnerPath);
    }, 90);
    try {
      expect(await withConfigLock(mismatchCtx, async () => "acquired")).toBe("acquired");
    } finally {
      clearTimeout(mismatchCleaner);
    }
  });

  it("expands Windows SDDL aliased trustees via CommonAce properties and verifies creation-time DACLs", async () => {
    const winCanonArgs = windowsCanonicalizeSddlCommand();
    const decodedCanon = Buffer.from(winCanonArgs[5]!, "base64").toString("utf16le");
    expect(decodedCanon).not.toContain("GetSddlForm");
    expect(decodedCanon).toContain("[System.Security.AccessControl.CommonAce]");
    expect(decodedCanon).toContain("$ace.AceQualifier");
    expect(decodedCanon).toContain("$ace.AceFlags");
    expect(decodedCanon).toContain("$ace.AccessMask");
    expect(decodedCanon).toContain("$ace.SecurityIdentifier.Value.ToUpperInvariant()");

    // Mocked-Windows verification (runs on every OS): `withConfigLock` creates the default `%APPDATA%\isent` directory via
    // `createProtectedObject` BEFORE creating `.config.lock`, and propagates protected-creation errors without falling back.
    const mockedAppData = tempDir();
    const { ctx: mockedWinCtx } = testContext({
      platform: "win32",
      env: { ISENT_CONFIG_DIR: undefined, APPDATA: mockedAppData },
    });
    const createdProtectedDirs: Array<{ path: string; kind: string; sddl: string }> = [];
    const expectedMockSid = "S-1-5-21-100-200-300-1001";
    await withConfigLock(
      mockedWinCtx,
      async () => {
        expect(createdProtectedDirs).toEqual([
          { path: join(mockedAppData, "isent"), kind: "dir", sddl: `D:P(A;;FA;;;BA)(A;;FA;;;${expectedMockSid})` },
        ]);
      },
      {
        platform: "win32",
        resolveUserSid: async () => expectedMockSid,
        createProtectedObject: async (targetPath, kind, sddl) => {
          // `.config.lock` must not exist yet when the default `isent` directory is created with its protected DACL.
          expect(existsSync(join(mockedAppData, "isent", ".config.lock"))).toBe(false);
          createdProtectedDirs.push({ path: targetPath, kind, sddl });
          mkdirSync(targetPath, { mode: 0o700 });
        },
        runAcl: async () => "",
        readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;${expectedMockSid})\r\n`,
      },
    );

    const failingAppData = tempDir();
    const { ctx: failingWinCtx } = testContext({
      platform: "win32",
      env: { ISENT_CONFIG_DIR: undefined, APPDATA: failingAppData },
    });
    await expect(
      withConfigLock(
        failingWinCtx,
        async () => {
          throw new Error("should not enter lock callback");
        },
        {
          platform: "win32",
          resolveUserSid: async () => expectedMockSid,
          createProtectedObject: async () => {
            throw new Error("CreateDirectoryW access denied");
          },
        },
      ),
    ).rejects.toThrow(/Could not create a private Windows config directory.*CreateDirectoryW access denied/);
    expect(existsSync(join(failingAppData, "isent"))).toBe(false);

    if (process.platform === "win32") {
      const laDir = tempDir();
      const laFile = join(laDir, "la-live-check.json");
      writeFileSync(laFile, "{}", { mode: 0o600 });

      // Real Windows PowerShell + .NET RawSecurityDescriptor / CommonAce execution with real aliased trustees (SY, LA, BU).
      const expandedSy = await expandWindowsSddlTrustees("D:PAI(A;;FA;;;BA)(A;;FA;;;SY)");
      expect(expandedSy).toBe("D:PAI(A;;FA;;;S-1-5-32-544)(A;;FA;;;S-1-5-18)");
      expect(() => verifyWindowsAclSddl("S-1-5-18", expandedSy)).not.toThrow();

      const expandedLa = await expandWindowsSddlTrustees("D:PAI(A;;FA;;;BA)(A;;FA;;;LA)");
      expect(expandedLa).toMatch(/^D:PAI\(A;;FA;;;S-1-5-32-544\)\(A;;FA;;;S-1-5-21-\d+(?:-\d+)+-500\)$/);
      const realLaSid = expandedLa.match(/S-1-5-21-\d+(?:-\d+)+-500/)![0];

      await expect(
        tightenWindowsAcl(laFile, {
          platform: "win32",
          resolveUserSid: async () => realLaSid,
          runAcl: async () => "",
          readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;LA)\r\n`,
        }),
      ).resolves.toBeUndefined();

      expect(
        await hasPrivateFilePermissions(laFile, {
          platform: "win32",
          resolveUserSid: async () => "S-1-5-18",
          readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\nD:PAI(A;;FA;;;BA)(A;;FA;;;SY)\r\n`,
        }),
      ).toBe(true);

      // Broad alias BU (S-1-5-32-545), non-FA bit-31 access mask (0x80000000), inherited/container AceFlags (OICI), and Deny ACE fail closed.
      for (const badSddl of [
        "D:PAI(A;;FA;;;BA)(A;;FA;;;BU)",
        "D:PAI(A;;0x80000000;;;BA)(A;;FA;;;SY)",
        "D:PAI(A;OICI;FA;;;BA)(A;;FA;;;SY)",
        "D:PAI(D;;FA;;;BA)(A;;FA;;;SY)",
      ]) {
        expect(
          await hasPrivateFilePermissions(laFile, {
            platform: "win32",
            resolveUserSid: async () => "S-1-5-18",
            readAclSddl: async (p) => `${p.split(/[\\/]/).pop()}\r\n${badSddl}\r\n`,
          }),
        ).toBe(false);
      }

      // End-to-end creation-time protected DACL and SetNamedSecurityInfoW DACL replacement on real Windows filesystem.
      const realWinDir = join(tempDir(), "isent");
      const realWinFile = join(realWinDir, "real-win-acl.json");
      await writePrivateFile(realWinFile, '{"ok":true}\n');
      expect(await hasPrivateFilePermissions(realWinFile)).toBe(true);

      // Existing file with an extra explicit BUILTIN\Users ACE is detected as non-private and stripped back to 2 ACEs by tightenWindowsAcl.
      execFileSync(windowsSystemExecutable("icacls.exe", process.env), [realWinFile, "/grant", "*S-1-5-32-545:(R)"], {
        windowsHide: true,
      });
      expect(await hasPrivateFilePermissions(realWinFile)).toBe(false);
      await tightenWindowsAcl(realWinFile);
      expect(await hasPrivateFilePermissions(realWinFile)).toBe(true);

      // Default `%APPDATA%\isent` config directory is created with a protected two-SID DACL BEFORE `.config.lock` is acquired.
      const fakeAppData = tempDir();
      const { ctx: defaultWinCtx } = testContext({
        platform: "win32",
        env: { ISENT_CONFIG_DIR: undefined, APPDATA: fakeAppData },
      });
      await withConfigLock(defaultWinCtx, async () => {
        const defaultIsentDir = join(fakeAppData, "isent");
        expect(existsSync(defaultIsentDir)).toBe(true);
        await expect(tightenWindowsAcl(defaultIsentDir)).resolves.toBeUndefined();
      });
    }
  });
});
