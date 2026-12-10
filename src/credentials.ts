import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir, isValidCredentialSlot, type StoreName, writePrivateFile } from "./config";
import type { Context } from "./context";
import { CliError } from "./errors";
import { runProgram } from "./programs";

/**
 * API keys live in the OS keychain, through the tools every system ships (no native addons): macOS `security`,
 * Linux `secret-tool` (Secret Service), Windows Credential Manager through PowerShell. The key always goes to these
 * tools on stdin, never as an argument, so it never shows in the process list. Where none works, the key goes to
 * `credentials` in the config directory, readable by the owner only. ISENT_CREDENTIAL_STORE=file forces the file.
 */
export interface CredentialStore {
  readonly name: StoreName;
  set(profile: string, key: string): Promise<void>;
  get(profile: string): Promise<string | null>;
  delete(profile: string): Promise<void>;
}

export const SERVICE = "isent-cli";
const KEY_FORMAT = /^is_(live|test)_[A-Za-z0-9_-]{8,}$/;

/** A pasted key, trimmed, or a usage error. */
export function checkKey(raw: string): string {
  const key = raw.trim();
  if (!KEY_FORMAT.test(key)) {
    throw new CliError("That does not look like an isent API key.", {
      exitCode: 3,
      name: "invalid_api_key",
      hint: "Keys start with is_live_ or is_test_.",
    });
  }
  return key;
}

/** `is_live_ab12cd…` (the prefix and 4 characters): enough to recognise a key, too little to use it. */
export function maskKey(key: string): string {
  const match = /^(is_(?:live|test)_)(.*)$/.exec(key);
  if (!match) return "…";
  return `${match[1]}${(match[2] as string).slice(0, 4)}…`;
}

export const keyPrefix = (key: string): string => maskKey(key).replace(/…$/, "");

class StoreError extends Error {
  readonly missingTool: boolean;
  constructor(message: string, missingTool = false) {
    super(message);
    this.missingTool = missingTool;
  }
}

const isMissingHelper = (result: { errorCode?: string }): boolean => result.errorCode === "ENOENT";

function checkCredentialSlot(slot: string): string {
  if (!isValidCredentialSlot(slot)) {
    throw new CliError(`Invalid credential slot "${slot}".`);
  }
  return slot;
}

function macosKeychain(ctx: Context): CredentialStore {
  return {
    name: "macos-keychain",
    async set(profile, key) {
      const slot = checkCredentialSlot(profile);
      // `security -i` reads its commands from stdin: the key stays out of argv. Slot and key are [A-Za-z0-9_-].
      const command = `add-generic-password -U -s ${SERVICE} -a ${slot} -l "isent CLI (${slot})" -w ${key}\n`;
      const result = await runProgram(ctx, "security", ["-i"], { input: command });
      if (isMissingHelper(result)) throw new StoreError(result.stderr.trim() || "security is not installed", true);
      if (result.code !== 0 || result.signal || result.errorCode || /error|could not/i.test(result.stderr))
        throw new StoreError(result.stderr.trim() || "security failed");
    },
    async get(profile) {
      const slot = checkCredentialSlot(profile);
      const result = await runProgram(ctx, "security", ["find-generic-password", "-s", SERVICE, "-a", slot, "-w"]);
      if (isMissingHelper(result)) throw new StoreError(result.stderr.trim() || "security is not installed", true);
      if (!result.signal && !result.errorCode && result.code === 44) return null;
      if (result.code !== 0 || result.signal || result.errorCode) throw new StoreError(result.stderr.trim() || "security failed");
      return result.stdout.trim() || null;
    },
    async delete(profile) {
      const slot = checkCredentialSlot(profile);
      const result = await runProgram(ctx, "security", ["delete-generic-password", "-s", SERVICE, "-a", slot]);
      if (isMissingHelper(result)) throw new StoreError(result.stderr.trim() || "security is not installed", true);
      if (!result.signal && !result.errorCode && (result.code === 0 || result.code === 44)) return;
      throw new StoreError(result.stderr.trim() || "security failed");
    },
  };
}

function secretService(ctx: Context): CredentialStore {
  return {
    name: "secret-service",
    async set(profile, key) {
      const slot = checkCredentialSlot(profile);
      const result = await runProgram(ctx, "secret-tool", ["store", `--label=isent CLI (${slot})`, "service", SERVICE, "account", slot], {
        input: key,
      });
      if (isMissingHelper(result)) throw new StoreError("secret-tool is not installed", true);
      if (result.code !== 0 || result.signal || result.errorCode) throw new StoreError(result.stderr.trim() || "secret-tool failed");
    },
    async get(profile) {
      const slot = checkCredentialSlot(profile);
      const result = await runProgram(ctx, "secret-tool", ["lookup", "service", SERVICE, "account", slot]);
      if (isMissingHelper(result)) throw new StoreError("secret-tool is not installed", true);
      if (!result.signal && !result.errorCode && result.code === 1 && !result.stdout.trim() && !result.stderr.trim()) return null;
      if (result.code !== 0 || result.signal || result.errorCode)
        throw new StoreError(result.stderr.trim() || (result.signal ? `secret-tool terminated by ${result.signal}` : "secret-tool failed"));
      return result.stdout.trim() || null;
    },
    async delete(profile) {
      const slot = checkCredentialSlot(profile);
      const result = await runProgram(ctx, "secret-tool", ["clear", "service", SERVICE, "account", slot]);
      if (!result.signal && !result.errorCode && result.code === 0) return;
      if (!result.signal && !result.errorCode && result.code === 1 && !result.stderr.trim()) {
        // GNOME libsecret's secret-tool clear exits 1 when zero items matched; require a clean exit-1 lookup with
        // no signal, no spawn error, and empty stdout/stderr to confirm no matching secret exists.
        const check = await runProgram(ctx, "secret-tool", ["lookup", "service", SERVICE, "account", slot]);
        if (!check.signal && !check.errorCode && check.code === 1 && !check.stdout.trim() && !check.stderr.trim()) return;
      }
      const reason = result.stderr.trim() || (result.signal ? `secret-tool terminated by ${result.signal}` : "secret-tool failed");
      throw new StoreError(reason);
    },
  };
}

/** CredWrite/CredRead/CredDelete (generic credentials) through PowerShell's Add-Type. The secret comes on stdin. */
const WINDOWS_CREDENTIALS = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class IsentCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);
  public static void Write(string target, string user, string secret) {
    byte[] bytes = Encoding.Unicode.GetBytes(secret);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2; c.CredentialBlobSize = bytes.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return null;
      throw new System.ComponentModel.Win32Exception(err);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
  public static void Delete(string target) {
    if (!CredDeleteW(target, 1, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err != 1168) throw new System.ComponentModel.Win32Exception(err);
    }
  }
}
'@
`;

/** The PowerShell arguments for one credential action (exported for tests); target and slot are passed via environment data. */
export function windowsCredentialCommand(action: "set" | "get" | "delete", profile: string): string[] {
  checkCredentialSlot(profile);
  const body = {
    set: "[IsentCredential]::Write($env:ISENT_CREDENTIAL_TARGET, $env:ISENT_CREDENTIAL_USER, [Console]::In.ReadToEnd())",
    get: "$v = [IsentCredential]::Read($env:ISENT_CREDENTIAL_TARGET); if ($null -eq $v) { exit 44 }; [Console]::Out.Write($v)",
    delete: "[IsentCredential]::Delete($env:ISENT_CREDENTIAL_TARGET)",
  }[action];
  const script = `${WINDOWS_CREDENTIALS}${body}\n`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
}

function windowsCredentialManager(ctx: Context): CredentialStore {
  const run = (action: "set" | "get" | "delete", profile: string, input?: string) => {
    const slot = checkCredentialSlot(profile);
    return runProgram(ctx, "powershell", windowsCredentialCommand(action, slot), {
      input,
      timeoutMs: 30_000,
      env: {
        ISENT_CREDENTIAL_TARGET: `${SERVICE}:${slot}`,
        ISENT_CREDENTIAL_USER: slot,
      },
    });
  };
  return {
    name: "windows-credential-manager",
    async set(profile, key) {
      const result = await run("set", profile, key);
      if (isMissingHelper(result)) throw new StoreError("PowerShell is not installed", true);
      if (result.code !== 0 || result.signal || result.errorCode) throw new StoreError(result.stderr.trim() || "PowerShell failed");
    },
    async get(profile) {
      const result = await run("get", profile);
      if (isMissingHelper(result)) throw new StoreError("PowerShell is not installed", true);
      if (!result.signal && !result.errorCode && result.code === 44) return null;
      if (result.code !== 0 || result.signal || result.errorCode) throw new StoreError(result.stderr.trim() || "PowerShell failed");
      return result.stdout.trim() || null;
    },
    async delete(profile) {
      const result = await run("delete", profile);
      if (isMissingHelper(result)) throw new StoreError("PowerShell is not installed", true);
      if (result.code !== 0 || result.signal || result.errorCode) throw new StoreError(result.stderr.trim() || "PowerShell failed");
    },
  };
}

export const credentialsPath = (ctx: Context): string => join(configDir(ctx), "credentials");

const emptyCredentialMap = (): Record<string, string> => Object.create(null) as Record<string, string>;

function fileStore(ctx: Context): CredentialStore {
  const read = async (): Promise<Record<string, string>> => {
    const path = credentialsPath(ctx);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyCredentialMap();
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliError(`Could not read ${path}: ${detail}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliError(`${path} is not valid JSON.`, { hint: "Fix or delete it, then run `isent login`." });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError(`${path} is not valid JSON.`, { hint: "Fix or delete it, then run `isent login`." });
    }
    const rawProfiles = (parsed as { profiles?: unknown }).profiles;
    if (rawProfiles === undefined) return emptyCredentialMap();
    if (!rawProfiles || typeof rawProfiles !== "object" || Array.isArray(rawProfiles)) {
      throw new CliError(`${path} is not valid JSON.`, { hint: "Fix or delete it, then run `isent login`." });
    }
    const out = emptyCredentialMap();
    for (const [k, v] of Object.entries(rawProfiles as Record<string, unknown>)) {
      if (!isValidCredentialSlot(k) || typeof v !== "string") {
        throw new CliError(`${path} is not valid JSON.`, { hint: "Fix or delete it, then run `isent login`." });
      }
      out[k] = v;
    }
    return out;
  };
  const write = (profiles: Record<string, string>) => writePrivateFile(credentialsPath(ctx), `${JSON.stringify({ profiles }, null, 2)}\n`);
  return {
    name: "file",
    async set(profile, key) {
      const slot = checkCredentialSlot(profile);
      const next = await read();
      next[slot] = key;
      await write(next);
    },
    async get(profile) {
      if (!isValidCredentialSlot(profile)) return null;
      const profiles = await read();
      return Object.hasOwn(profiles, profile) ? (profiles[profile] ?? null) : null;
    },
    async delete(profile) {
      if (!isValidCredentialSlot(profile)) return;
      const profiles = await read();
      if (!Object.hasOwn(profiles, profile)) return;
      delete profiles[profile];
      await write(profiles);
    },
  };
}

/** The store for this system, before any fallback. */
export function systemStore(ctx: Context): CredentialStore {
  if (ctx.env.ISENT_CREDENTIAL_STORE === "file") return fileStore(ctx);
  if (ctx.platform === "darwin") return macosKeychain(ctx);
  if (ctx.platform === "win32") return windowsCredentialManager(ctx);
  if (ctx.platform === "linux" || ctx.platform === "freebsd" || ctx.platform === "openbsd") return secretService(ctx);
  return fileStore(ctx);
}

export function storeByName(ctx: Context, name: StoreName): CredentialStore {
  if (name === "file") return fileStore(ctx);
  if (name === "macos-keychain") return macosKeychain(ctx);
  if (name === "windows-credential-manager") return windowsCredentialManager(ctx);
  return secretService(ctx);
}

/** Saves the key in the system store, or in the file when that store does not work here. Returns where it went. */
export async function saveKey(ctx: Context, profile: string, key: string): Promise<{ store: StoreName; fallbackReason?: string }> {
  const slot = checkCredentialSlot(profile);
  const store = systemStore(ctx);
  let wroteSystemStore = false;
  try {
    await store.set(slot, key);
    wroteSystemStore = true;
    // Read it back: some keyrings accept a write they cannot serve (no unlocked collection).
    if ((await store.get(slot)) !== key) throw new StoreError("the key did not read back");
    return { store: store.name };
  } catch (error) {
    if (store.name === "file") throw error;
    const initialSpawnMissing = !wroteSystemStore && error instanceof StoreError && error.missingTool;
    if (!initialSpawnMissing) {
      let confirmedAbsent = false;
      if (!wroteSystemStore) {
        try {
          confirmedAbsent = (await store.get(slot)) === null;
        } catch {
          confirmedAbsent = false;
        }
      }
      if (!confirmedAbsent) {
        try {
          await store.delete(slot);
          if ((await store.get(slot)) !== null) {
            throw new StoreError("the partial keychain entry remained readable after deletion");
          }
        } catch (cleanupError) {
          const readReason = error instanceof Error ? error.message : String(error);
          const cleanReason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new CliError(
            `Could not verify or reconcile the saved key in ${store.name} (${readReason}), and removing any partial keychain entry failed (${cleanReason}).`,
          );
        }
      }
    }
    await fileStore(ctx).set(slot, key);
    return { store: "file", fallbackReason: error instanceof Error ? error.message : String(error) };
  }
}

export async function readKey(ctx: Context, profile: string, store: StoreName): Promise<string | null> {
  try {
    return await storeByName(ctx, store).get(profile);
  } catch (error) {
    if (error instanceof CliError) throw error;
    return null;
  }
}

/** Removes the profile's key from `store`, propagating store deletion failures. */
export async function deleteKey(ctx: Context, profile: string, store: StoreName): Promise<void> {
  try {
    await storeByName(ctx, store).delete(profile);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`Could not remove the stored key for "${profile}" from ${store}: ${detail}`);
  }
}

/**
 * Logout: removes the profile's key from the store it is recorded in and from the credentials file, where an
 * earlier fallback may have left a copy.
 */
export async function forgetKey(ctx: Context, profile: string, store: StoreName): Promise<void> {
  let primaryError: unknown;
  try {
    await deleteKey(ctx, profile, store);
  } catch (error) {
    primaryError = error;
  }
  if (store !== "file") await deleteKey(ctx, profile, "file");
  if (primaryError !== undefined) throw primaryError;
}
