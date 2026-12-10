import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { promisify } from "node:util";
import type { Context } from "./context";
import { CliError, usage } from "./errors";
import { windowsSystemRoot } from "./programs";

const execFileAsync = promisify(execFile);

/** Where a profile's key is kept. */
export type StoreName = "macos-keychain" | "secret-service" | "windows-credential-manager" | "file";

export interface Profile {
  /** The key's start (`is_live_ab12`): enough to recognise it, never the key. */
  keyPrefix: string;
  mode: "live" | "test";
  /** Known after login: full_access, or sending_access (can only send). Null when the app did not say. */
  permission: "full_access" | "sending_access" | null;
  /** From `login --web`. */
  teamName: string | null;
  keyId: string | null;
  store: StoreName;
  createdAt: string;
  /**
   * The origin of the API the key was saved for (`https://api.isent.dev`): the CLI sends the key there only.
   * Missing in profiles saved before it was recorded, which belong to the default API.
   */
  apiOrigin?: string;
  /** Unique per-login store account slot (`<profile>--<randomHex>`); missing only in legacy configs written before slot isolation. */
  credentialAccount?: string;
  /** When the key stops working (ISO 8601), from `login --web`; null or missing when it does not expire or is unknown. */
  expiresAt?: string | null;
  /** The origin of the app that issued the key, from `login --web`: with `apiOrigin`, the pair checked at login. */
  appOrigin?: string;
}

export interface Config {
  activeProfile: string;
  profiles: Record<string, Profile>;
}

export const DEFAULT_PROFILE = "default";
const PROFILE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const CREDENTIAL_SLOT_SUFFIX = /^[0-9a-f]{16}$/;
const FORBIDDEN_PROFILE_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const VALID_STORES = new Set<StoreName>(["macos-keychain", "secret-service", "windows-credential-manager", "file"]);

/**
 * Canonical storage keys claimed by a profile's effective credential slot:
 * - Windows Credential Manager generic target names (`isent-cli:<slot>`) are case-insensitive (`CREDENTIALW.TargetName`),
 *   so `windows-credential-manager` canonicalizes ASCII slots with `.toLowerCase()`.
 * - `macos-keychain`, `secret-service`, and `file` match account/property names case-sensitively.
 * - Every profile also claims `file:<slot>` because `forgetKey` clears any fallback entry in `credentials`.
 */
export function credentialBackendKeys(store: StoreName, slot: string): string[] {
  const canonical = store === "windows-credential-manager" ? slot.toLowerCase() : slot;
  const primary = `${store}:${canonical}`;
  const fileFallback = `file:${slot}`;
  return primary === fileFallback ? [primary] : [primary, fileFallback];
}

export function emptyProfiles(): Record<string, Profile> {
  return Object.create(null) as Record<string, Profile>;
}

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME.test(name) && !name.includes("--") && !FORBIDDEN_PROFILE_NAMES.has(name) && !(name in Object.prototype);
}

export function checkProfileName(name: string): string {
  if (!isValidProfileName(name)) {
    throw usage(`"${name}" is not a valid profile name.`, "Use letters, digits, single - and _ (up to 64).");
  }
  return name;
}

export function isValidCredentialAccount(profile: string, account: string): boolean {
  if (!isValidProfileName(profile)) return false;
  if (account === profile) return true;
  const prefix = `${profile}--`;
  return account.startsWith(prefix) && CREDENTIAL_SLOT_SUFFIX.test(account.slice(prefix.length));
}

export function isValidCredentialSlot(slot: string): boolean {
  if (FORBIDDEN_PROFILE_NAMES.has(slot) || slot in Object.prototype) return false;
  const sep = slot.lastIndexOf("--");
  if (sep > 0 && CREDENTIAL_SLOT_SUFFIX.test(slot.slice(sep + 2))) {
    return isValidProfileName(slot.slice(0, sep));
  }
  return isValidProfileName(slot);
}

/**
 * Allocates a fresh, unique store account slot for every login (`<profile>--<randomHex>`). Combined with atomic
 * `config.json` replacement and `withConfigLock`, neither an interrupted login nor concurrent first logins can ever
 * pair one login's credential with another login's `apiOrigin`.
 */
export function nextCredentialAccount(profile: string): string {
  checkProfileName(profile);
  return `${profile}--${randomBytes(8).toString("hex")}`;
}

export function storedCredentialAccount(profile: string, stored: Profile): string {
  checkProfileName(profile);
  if (stored.credentialAccount === undefined) return profile;
  if (typeof stored.credentialAccount !== "string" || !isValidCredentialAccount(profile, stored.credentialAccount)) {
    throw new CliError(`Profile "${profile}" has an invalid credential slot in ${"config.json"}.`, {
      hint: `Fix or delete config.json, then run \`isent login --profile ${profile}\`.`,
    });
  }
  return stored.credentialAccount;
}

/** `ISENT_CONFIG_DIR`, else `%APPDATA%\isent` on Windows, else `$XDG_CONFIG_HOME/isent` or `~/.config/isent`. */
export function configDir(ctx: Context): string {
  if (ctx.env.ISENT_CONFIG_DIR) return ctx.env.ISENT_CONFIG_DIR;
  if (ctx.platform === "win32") return join(ctx.env.APPDATA ?? join(ctx.homedir, "AppData", "Roaming"), "isent");
  return join(ctx.env.XDG_CONFIG_HOME || join(ctx.homedir, ".config"), "isent");
}

export const configPath = (ctx: Context): string => join(configDir(ctx), "config.json");

export async function loadConfig(ctx: Context): Promise<Config> {
  const path = configPath(ctx);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { activeProfile: DEFAULT_PROFILE, profiles: emptyProfiles() };
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`Could not read ${path}: ${detail}`);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    const obj = parsed as { activeProfile?: unknown; profiles?: unknown };
    if (obj.profiles !== undefined && (!obj.profiles || typeof obj.profiles !== "object" || Array.isArray(obj.profiles))) {
      throw new Error("invalid profiles object");
    }
    const profiles = emptyProfiles();
    const seenBackendKeys = new Set<string>();
    if (obj.profiles !== undefined) {
      for (const [key, value] of Object.entries(obj.profiles as Record<string, unknown>)) {
        if (!isValidProfileName(key)) {
          throw new Error(`invalid profile name ${key}`);
        }
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error(`invalid profile entry ${key}`);
        }
        const rawStore = (value as { store?: unknown }).store;
        if (typeof rawStore !== "string" || !VALID_STORES.has(rawStore as StoreName)) {
          throw new Error(`invalid store for profile ${key}`);
        }
        const rawSlot = (value as { credentialAccount?: unknown }).credentialAccount;
        if (rawSlot !== undefined && (typeof rawSlot !== "string" || !isValidCredentialAccount(key, rawSlot))) {
          throw new Error(`invalid credentialAccount for profile ${key}`);
        }
        const effectiveSlot = storedCredentialAccount(key, value as Profile);
        const claimedKeys = credentialBackendKeys(rawStore as StoreName, effectiveSlot);
        for (const backendKey of claimedKeys) {
          if (seenBackendKeys.has(backendKey)) {
            throw new Error(`ambiguous credentialAccount ${backendKey}`);
          }
        }
        for (const backendKey of claimedKeys) {
          seenBackendKeys.add(backendKey);
        }
        profiles[key] = value as Profile;
      }
    }
    const activeProfile =
      typeof obj.activeProfile === "string" && isValidProfileName(obj.activeProfile) ? obj.activeProfile : DEFAULT_PROFILE;
    return { activeProfile, profiles };
  } catch {
    throw new CliError(`${path} is not valid JSON.`, { hint: "Fix or delete it, then run `isent login`." });
  }
}

export interface WindowsAclOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runAcl?: (file: string, args: readonly string[]) => Promise<string | undefined>;
  resolveUserSid?: () => Promise<string>;
  readAclSddl?: (targetPath: string) => Promise<string>;
  expandSddlSids?: (sddl: string) => Promise<string>;
  createProtectedObject?: (targetPath: string, kind: "dir" | "file", sddl: string) => Promise<void>;
}

export function windowsSystemExecutable(
  name: "whoami.exe" | "icacls.exe" | "WindowsPowerShell\\v1.0\\powershell.exe",
  env: NodeJS.ProcessEnv = process.env,
): string {
  return win32.join(windowsSystemRoot(env), "System32", name);
}

const WINDOWS_PROTECTED_CREATE = `$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class IsentWin32PrivateCreate {
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
    string sddl, uint revision, out IntPtr sd, out uint sdSize);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorDacl(
    IntPtr pSecurityDescriptor,
    [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclPresent,
    out IntPtr pDacl,
    [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclDefaulted);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern uint SetNamedSecurityInfoW(
    string pObjectName, int ObjectType, uint SecurityInfo,
    IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr LocalFree(IntPtr hMem);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateDirectoryW(string lpPathName, ref SECURITY_ATTRIBUTES lpSecurityAttributes);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode,
    ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition,
    uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);
  public static void Create(string path, string kind, string sddl, string childFile) {
    IntPtr pSd = IntPtr.Zero;
    uint sdSize = 0;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1u, out pSd, out sdSize)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
      sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
      sa.lpSecurityDescriptor = pSd;
      sa.bInheritHandle = false;
      if (kind == "dir") {
        if (!CreateDirectoryW(path, ref sa)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!string.IsNullOrEmpty(childFile)) {
          IntPtr hc = CreateFileW(childFile, 0x40000000u, 0u, ref sa, 1u, 0x00200080u, IntPtr.Zero);
          if (hc == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
          CloseHandle(hc);
        }
      } else {
        IntPtr h = CreateFileW(path, 0x40000000u, 0u, ref sa, 1u, 0x00200080u, IntPtr.Zero);
        if (h == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(h);
      }
    } finally {
      if (pSd != IntPtr.Zero) LocalFree(pSd);
    }
  }
  public static void SetDacl(string path, string sddl) {
    IntPtr pSd = IntPtr.Zero;
    uint sdSize = 0;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1u, out pSd, out sdSize)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      bool present = false;
      bool defaulted = false;
      IntPtr pDacl = IntPtr.Zero;
      if (!GetSecurityDescriptorDacl(pSd, out present, out pDacl, out defaulted)) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
      if (!present || pDacl == IntPtr.Zero) {
        throw new InvalidOperationException("SDDL did not produce a discretionary ACL");
      }
      uint rc = SetNamedSecurityInfoW(path, 1, 0x80000004u, IntPtr.Zero, IntPtr.Zero, pDacl, IntPtr.Zero);
      if (rc != 0u) throw new Win32Exception((int)rc);
    } finally {
      if (pSd != IntPtr.Zero) LocalFree(pSd);
    }
  }
}
'@
if ($env:ISENT_PRIV_DLL -and (Test-Path -LiteralPath $env:ISENT_PRIV_DLL)) {
  Add-Type -Path $env:ISENT_PRIV_DLL
} else {
  Add-Type -TypeDefinition $code
}
if ($env:ISENT_PRIV_KIND -eq 'set') {
  [IsentWin32PrivateCreate]::SetDacl($env:ISENT_PRIV_PATH, $env:ISENT_PRIV_SDDL)
} else {
  [IsentWin32PrivateCreate]::Create($env:ISENT_PRIV_PATH, $env:ISENT_PRIV_KIND, $env:ISENT_PRIV_SDDL, $env:ISENT_PRIV_CHILD_FILE)
}
if ($env:ISENT_PRIV_OUT_DLL -and -not (Test-Path -LiteralPath $env:ISENT_PRIV_OUT_DLL)) {
  Add-Type -TypeDefinition $code -OutputAssembly $env:ISENT_PRIV_OUT_DLL | Out-Null
}
`;

/** PowerShell arguments to create a directory or file with a protected two-SID DACL (`SECURITY_ATTRIBUTES`) at creation time. */
export function windowsProtectedCreateCommand(): string[] {
  const encoded = Buffer.from(WINDOWS_PROTECTED_CREATE, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
}

const ADMINS_SID = "S-1-5-32-544";
const NUMERIC_SID_RE = /^S-1-\d+(?:-\d+)+$/i;

const WINDOWS_CANONICALIZE_SDDL = `$ErrorActionPreference = 'Stop'
$raw = $env:ISENT_RAW_SDDL
$sd = New-Object System.Security.AccessControl.RawSecurityDescriptor($raw)
$flags = ''
if (($sd.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -ne 0) { $flags += 'P' }
if (($sd.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited) -ne 0) { $flags += 'AI' }
if (($sd.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInheritRequired) -ne 0) { $flags += 'AR' }
$parts = New-Object System.Collections.Generic.List[string]
if ($null -ne $sd.DiscretionaryAcl) {
  foreach ($ace in $sd.DiscretionaryAcl) {
    if (($ace -isnot [System.Security.AccessControl.CommonAce]) -or $ace.IsCallback) {
      $parts.Add('(UNSUPPORTED;;;;;S-1-0-0)')
      continue
    }
    $aceType = switch ($ace.AceQualifier) {
      ([System.Security.AccessControl.AceQualifier]::AccessAllowed) { 'A' }
      ([System.Security.AccessControl.AceQualifier]::AccessDenied) { 'D' }
      ([System.Security.AccessControl.AceQualifier]::SystemAudit) { 'AU' }
      ([System.Security.AccessControl.AceQualifier]::SystemAlarm) { 'AL' }
      default { [string][int]$ace.AceQualifier }
    }
    $aceFlags = if ([int]$ace.AceFlags -eq 0) { '' } else { '0x' + ([int]$ace.AceFlags).ToString('X') }
    $mask = ([int64]$ace.AccessMask -band 0xFFFFFFFFL)
    $rights = if ($mask -eq 0x001F01FFL) { 'FA' } else { '0x' + $mask.ToString('X8') }
    $sid = $ace.SecurityIdentifier.Value.ToUpperInvariant()
    $parts.Add("($aceType;$aceFlags;$rights;;;$sid)")
  }
}
[Console]::Out.Write('D:' + $flags + ($parts -join ''))
`;

export function windowsCanonicalizeSddlCommand(): string[] {
  const encoded = Buffer.from(WINDOWS_CANONICALIZE_SDDL, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
}

const BROAD_WINDOWS_SIDS = new Set([
  "S-1-1-0", // Everyone
  "S-1-5-32-545", // BUILTIN\Users
  "S-1-5-11", // Authenticated Users
  "S-1-5-32-546", // BUILTIN\Guests
  "S-1-5-7", // Anonymous Logon
  "S-1-5-2", // Network
  "S-1-5-4", // Interactive
]);

function parseWhoamiUserSid(csvOutput: string): string {
  const line = csvOutput
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return "";
  const match = /"(S-1-\d+(?:-\d+)+)"\s*$/i.exec(line) ?? /(?:^|,)\s*(S-1-\d+(?:-\d+)+)\s*$/i.exec(line);
  return match?.[1]?.toUpperCase() ?? "";
}

function extractSavedSddl(targetPath: string, savedText: string): string {
  const lines = savedText
    .replace(/^\uFEFF/, "")
    .replace(/\0/g, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 1 && /^D:/i.test(lines[0] ?? "")) {
    return lines[0] ?? "";
  }
  if (lines.length < 2) {
    throw new Error("icacls /save returned incomplete SDDL output");
  }
  const expectedName = basename(targetPath).toLowerCase();
  const savedName = (lines[0] ?? "").toLowerCase();
  if (savedName !== expectedName && !savedName.endsWith(`\\${expectedName}`)) {
    throw new Error(`icacls /save target mismatch ("${lines[0]}")`);
  }
  const sddlLine = lines[1] ?? "";
  if (!/^D:/i.test(sddlLine)) {
    throw new Error("icacls /save did not produce a DACL SDDL descriptor");
  }
  return sddlLine;
}

export function verifyWindowsAclSddl(userSid: string, rawSddl: string): void {
  const userSidUpper = userSid.trim().toUpperCase();
  if (!NUMERIC_SID_RE.test(userSidUpper) || BROAD_WINDOWS_SIDS.has(userSidUpper) || userSidUpper === ADMINS_SID) {
    throw new Error(`invalid current-user SID "${userSid}"`);
  }
  const sddl = rawSddl.trim();
  const headerMatch = /^D:([A-Z]+)((?:\([^()]+\))+)$/i.exec(sddl);
  if (!headerMatch || headerMatch[1] === undefined || headerMatch[2] === undefined) {
    throw new Error(`unparseable or unprotected DACL SDDL "${sddl}"`);
  }
  const daclFlags = headerMatch[1].toUpperCase();
  // SE_DACL_PROTECTED ('P') must be set so parent-directory ACE inheritance is kernel-disabled.
  if (!daclFlags.includes("P")) {
    throw new Error(`DACL SDDL is not protected against inheritance ("D:${daclFlags}")`);
  }
  const aceClauses = headerMatch[2].match(/\([^()]+\)/g) ?? [];
  if (aceClauses.length !== 2) {
    throw new Error(`expected exactly 2 explicit ACEs (current user + Administrators) in DACL, found ${aceClauses.length}`);
  }
  const allowedSids = new Set([userSidUpper, ADMINS_SID]);
  const seenSids = new Set<string>();
  for (const clause of aceClauses) {
    const fields = clause.slice(1, -1).split(";");
    if (fields.length !== 6) {
      throw new Error(`malformed SDDL ACE "${clause}"`);
    }
    const aceType = (fields[0] ?? "").trim().toUpperCase();
    const aceFlags = (fields[1] ?? "").trim().toUpperCase();
    const rights = (fields[2] ?? "").trim().toUpperCase();
    const objGuid = (fields[3] ?? "").trim();
    const inhObjGuid = (fields[4] ?? "").trim();
    const rawTrustee = (fields[5] ?? "").trim().toUpperCase();

    if (aceType !== "A") {
      throw new Error(`unexpected non-allow ACE type "${aceType}" in "${clause}"`);
    }
    if (aceFlags !== "") {
      throw new Error(`unexpected or inherited ACE flags "${aceFlags}" in "${clause}"`);
    }
    if (rights !== "FA") {
      throw new Error(`unexpected ACE access rights "${rights}" in "${clause}"`);
    }
    if (objGuid !== "" || inhObjGuid !== "") {
      throw new Error(`unexpected object GUIDs in ACE "${clause}"`);
    }
    let normalizedSid = rawTrustee;
    if (rawTrustee === "BA") {
      normalizedSid = ADMINS_SID;
    } else if (!NUMERIC_SID_RE.test(rawTrustee)) {
      throw new Error(`unexpanded or unauthorized trustee alias "${rawTrustee}" on private path`);
    }
    if (!allowedSids.has(normalizedSid)) {
      throw new Error(`unauthorized trustee SID "${rawTrustee}" on private path`);
    }
    if (seenSids.has(normalizedSid)) {
      throw new Error(`duplicate trustee SID "${normalizedSid}" in effective DACL`);
    }
    seenSids.add(normalizedSid);
  }
  if (!seenSids.has(userSidUpper) || !seenSids.has(ADMINS_SID)) {
    throw new Error("effective DACL must grant both current-user SID and Administrators SID");
  }
}

let cachedProcessWindowsSidPromise: Promise<string> | null = null;

async function resolveValidatedWindowsSid(targetPath: string, options: WindowsAclOptions = {}): Promise<string> {
  const canCache = process.platform === "win32" && !options.resolveUserSid && !options.env;
  const env = options.env ?? process.env;
  const whoamiExe = windowsSystemExecutable("whoami.exe", env);
  const resolveUserSid =
    options.resolveUserSid ??
    (() => {
      if (canCache) {
        if (!cachedProcessWindowsSidPromise) {
          cachedProcessWindowsSidPromise = execFileAsync(whoamiExe, ["/user", "/fo", "csv", "/nh"], {
            windowsHide: true,
            timeout: 5_000,
          })
            .then(({ stdout }) => parseWhoamiUserSid(stdout))
            .catch((err) => {
              cachedProcessWindowsSidPromise = null;
              throw err;
            });
        }
        return cachedProcessWindowsSidPromise;
      }
      return execFileAsync(whoamiExe, ["/user", "/fo", "csv", "/nh"], {
        windowsHide: true,
        timeout: 5_000,
      }).then(({ stdout }) => parseWhoamiUserSid(stdout));
    });
  let userSid = "";
  try {
    userSid = (await resolveUserSid()).trim().toUpperCase();
  } catch (error) {
    throw new CliError(
      `Could not determine the current Windows user SID to set a private ACL on ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!NUMERIC_SID_RE.test(userSid) || BROAD_WINDOWS_SIDS.has(userSid) || userSid === ADMINS_SID) {
    throw new CliError(`Could not determine a valid Windows user SID to set a private ACL on ${targetPath}.`);
  }
  return userSid;
}

const cachedExpandedSddl = new Map<string, Promise<string>>();

export async function expandWindowsSddlTrustees(rawSddl: string, options: WindowsAclOptions = {}): Promise<string> {
  const sddl = rawSddl.trim();
  // Only expand when an ACE contains a two-letter SDDL trustee alias other than machine-independent `BA` (S-1-5-32-544).
  const hasNonBaAlias = (sddl.match(/\([^()]+\)/g) ?? []).some((clause) => {
    const trustee = (clause.slice(1, -1).split(";")[5] ?? "").trim().toUpperCase();
    return trustee !== "BA" && !NUMERIC_SID_RE.test(trustee);
  });
  if (!hasNonBaAlias) return sddl;
  if (options.expandSddlSids) {
    return (await options.expandSddlSids(sddl)).trim();
  }
  if (process.platform === "win32") {
    const useCache = !options.env;
    if (useCache) {
      const hit = cachedExpandedSddl.get(sddl);
      if (hit) return hit;
    }
    const env = options.env ?? process.env;
    const psExe = windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe", env);
    const pending = execFileAsync(psExe, windowsCanonicalizeSddlCommand(), {
      windowsHide: true,
      timeout: 10_000,
      env: { ...env, ISENT_RAW_SDDL: sddl },
    })
      .then(({ stdout }) => stdout.trim())
      .catch((err) => {
        if (useCache) cachedExpandedSddl.delete(sddl);
        throw err;
      });
    if (useCache && cachedExpandedSddl.size < 256) cachedExpandedSddl.set(sddl, pending);
    return pending;
  }
  return sddl;
}

interface ProtectedWinRuntimeCache {
  dumpDir: string;
  helperDll: string;
}

const cachedWindowsRuntimeBySid = new Map<string, Promise<ProtectedWinRuntimeCache>>();

async function ensureWindowsProtectedRuntime(userSid: string, options: WindowsAclOptions = {}): Promise<ProtectedWinRuntimeCache | null> {
  if (process.platform !== "win32" || options.createProtectedObject || options.env) return null;
  let pending = cachedWindowsRuntimeBySid.get(userSid);
  if (!pending) {
    pending = (async () => {
      const dumpDir = join(tmpdir(), `isent-win-${process.pid}-${randomBytes(8).toString("hex")}`);
      const helperDll = join(dumpDir, "IsentWin32PrivateCreate.dll");
      const sddl = `D:P(A;;FA;;;BA)(A;;FA;;;${userSid})`;
      const psExe = windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe", process.env);
      await execFileAsync(psExe, windowsProtectedCreateCommand(), {
        windowsHide: true,
        timeout: 20_000,
        env: {
          ...process.env,
          ISENT_PRIV_PATH: dumpDir,
          ISENT_PRIV_KIND: "dir",
          ISENT_PRIV_SDDL: sddl,
          ISENT_PRIV_CHILD_FILE: "",
          ISENT_PRIV_OUT_DLL: helperDll,
        },
      });
      process.once("exit", () => {
        try {
          rmSync(dumpDir, { recursive: true, force: true });
        } catch {}
      });
      return { dumpDir, helperDll };
    })().catch((err) => {
      cachedWindowsRuntimeBySid.delete(userSid);
      throw err;
    });
    cachedWindowsRuntimeBySid.set(userSid, pending);
  }
  const rt = await pending;
  const st = await lstat(rt.dumpDir).catch(() => null);
  if (!st?.isDirectory()) {
    cachedWindowsRuntimeBySid.delete(userSid);
    return ensureWindowsProtectedRuntime(userSid, options);
  }
  return rt;
}

async function createWindowsObjectWithProtectedDacl(
  targetPath: string,
  kind: "dir" | "file",
  userSid: string,
  options: WindowsAclOptions = {},
  childFile?: string,
): Promise<void> {
  const sddl = `D:P(A;;FA;;;BA)(A;;FA;;;${userSid})`;
  if (options.createProtectedObject) {
    await options.createProtectedObject(targetPath, kind, sddl);
    if (kind === "dir" && childFile) {
      await options.createProtectedObject(childFile, "file", sddl);
    }
    return;
  }
  if (process.platform === "win32") {
    const rt = await ensureWindowsProtectedRuntime(userSid, options);
    const env = options.env ?? process.env;
    const psExe = windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe", env);
    await execFileAsync(psExe, windowsProtectedCreateCommand(), {
      windowsHide: true,
      timeout: 15_000,
      env: {
        ...env,
        ISENT_PRIV_PATH: targetPath,
        ISENT_PRIV_KIND: kind,
        ISENT_PRIV_SDDL: sddl,
        ISENT_PRIV_CHILD_FILE: childFile ?? "",
        ISENT_PRIV_DLL: rt?.helperDll ?? "",
      },
    });
    return;
  }
  // Cross-platform unit test fallback when mocking `platform: "win32"` on a POSIX host without powershell.exe.
  if (kind === "dir") {
    await mkdir(targetPath, { mode: 0o700 });
    if (childFile) {
      const excl = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
      const handle = await open(childFile, excl, 0o600);
      await handle.close();
    }
  } else {
    const excl = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(targetPath, excl, 0o600);
    await handle.close();
  }
}

async function readWindowsAclSddlViaIcacls(
  icaclsExe: string,
  inspectedPath: string,
  userSid: string,
  runAcl: (file: string, args: readonly string[]) => Promise<string | undefined>,
  options: WindowsAclOptions,
): Promise<string> {
  const rt = await ensureWindowsProtectedRuntime(userSid, options);
  if (rt) {
    const aclDumpPath = join(rt.dumpDir, `inspect-${randomBytes(8).toString("hex")}.acl`);
    const excl = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const h = await open(aclDumpPath, excl, 0o600);
    await h.close();
    try {
      await runAcl(icaclsExe, [inspectedPath, "/save", aclDumpPath, "/q"]);
      const buf = await readFile(aclDumpPath);
      const decoded =
        buf.length >= 2 && (buf[1] === 0 || (buf[0] === 0xff && buf[1] === 0xfe)) ? buf.toString("utf16le") : buf.toString("utf8");
      return extractSavedSddl(inspectedPath, decoded);
    } finally {
      await unlink(aclDumpPath).catch(() => {});
    }
  }
  const dumpDir = join(tmpdir(), `isent-acl-${process.pid}-${randomBytes(8).toString("hex")}`);
  const aclDumpPath = join(dumpDir, "inspect.acl");
  await createWindowsObjectWithProtectedDacl(dumpDir, "dir", userSid, options, aclDumpPath);
  try {
    await runAcl(icaclsExe, [inspectedPath, "/save", aclDumpPath, "/q"]);
    const buf = await readFile(aclDumpPath);
    const decoded =
      buf.length >= 2 && (buf[1] === 0 || (buf[0] === 0xff && buf[1] === 0xfe)) ? buf.toString("utf16le") : buf.toString("utf8");
    return extractSavedSddl(inspectedPath, decoded);
  } finally {
    await unlink(aclDumpPath).catch(() => {});
    await rmdir(dumpDir).catch(() => {});
  }
}

async function setWindowsProtectedDacl(targetPath: string, userSid: string, options: WindowsAclOptions = {}): Promise<void> {
  const sddl = `D:P(A;;FA;;;BA)(A;;FA;;;${userSid})`;
  const rt = await ensureWindowsProtectedRuntime(userSid, options);
  const env = options.env ?? process.env;
  const psExe = windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe", env);
  await execFileAsync(psExe, windowsProtectedCreateCommand(), {
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...env,
      ISENT_PRIV_PATH: targetPath,
      ISENT_PRIV_KIND: "set",
      ISENT_PRIV_SDDL: sddl,
      ISENT_PRIV_CHILD_FILE: "",
      ISENT_PRIV_DLL: rt?.helperDll ?? "",
    },
  });
}

export async function tightenWindowsAcl(targetPath: string, options: WindowsAclOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return;
  const env = options.env ?? process.env;
  const icaclsExe = windowsSystemExecutable("icacls.exe", env);
  const userSid = await resolveValidatedWindowsSid(targetPath, options);
  const runAcl =
    options.runAcl ??
    (async (file: string, args: readonly string[]) => {
      const { stdout } = await execFileAsync(file, [...args], { windowsHide: true, timeout: 5_000 });
      return stdout;
    });
  const readAclSddl =
    options.readAclSddl ?? ((inspectedPath: string) => readWindowsAclSddlViaIcacls(icaclsExe, inspectedPath, userSid, runAcl, options));
  try {
    await runAcl(icaclsExe, [targetPath, "/inheritance:r", "/grant:r", `*${userSid}:(F)`, `*${ADMINS_SID}:(F)`]);
    const saved = await readAclSddl(targetPath);
    const sddl = await expandWindowsSddlTrustees(extractSavedSddl(targetPath, saved), options);
    try {
      verifyWindowsAclSddl(userSid, sddl);
    } catch (verifyError) {
      // `icacls /inheritance:r /grant:r` does not remove pre-existing explicit ACEs belonging to other trustees on an
      // already-existing directory or file; atomically replace the full DACL via Win32 `SetNamedSecurityInfoW` and
      // re-verify independently through `icacls /save`.
      if (process.platform === "win32" && !options.runAcl && !options.readAclSddl) {
        await setWindowsProtectedDacl(targetPath, userSid, options);
        const replacedSaved = await readAclSddl(targetPath);
        const replacedSddl = await expandWindowsSddlTrustees(extractSavedSddl(targetPath, replacedSaved), options);
        verifyWindowsAclSddl(userSid, replacedSddl);
      } else {
        throw verifyError;
      }
    }
  } catch (error) {
    throw new CliError(`Could not set a private Windows ACL on ${targetPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function hasPrivateFilePermissions(targetPath: string, options: WindowsAclOptions = {}): Promise<boolean> {
  const info = await lstat(targetPath).catch(() => null);
  if (!info?.isFile()) return false;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return (info.mode & 0o077) === 0;
  }
  const env = options.env ?? process.env;
  const icaclsExe = windowsSystemExecutable("icacls.exe", env);
  const runAcl =
    options.runAcl ??
    (async (file: string, args: readonly string[]) => {
      const { stdout } = await execFileAsync(file, [...args], { windowsHide: true, timeout: 5_000 });
      return stdout;
    });
  try {
    const userSid = await resolveValidatedWindowsSid(targetPath, options);
    const readAclSddl =
      options.readAclSddl ?? ((inspectedPath: string) => readWindowsAclSddlViaIcacls(icaclsExe, inspectedPath, userSid, runAcl, options));
    const saved = await readAclSddl(targetPath);
    const sddl = await expandWindowsSddlTrustees(extractSavedSddl(targetPath, saved), options);
    verifyWindowsAclSddl(userSid, sddl);
    return true;
  } catch {
    return false;
  }
}

async function ensurePrivateConfigDir(
  dir: string,
  aclOptions?: WindowsAclOptions,
  { isConfigRoot = false }: { isConfigRoot?: boolean } = {},
): Promise<void> {
  const platform = aclOptions?.platform ?? process.platform;
  const existing = await lstat(dir).catch(() => null);
  const shouldProtect = basename(dir) === "isent" || (isConfigRoot && !existing);
  if (shouldProtect) {
    if (platform === "win32") {
      const winSid = await resolveValidatedWindowsSid(dir, aclOptions);
      if (!existing) {
        await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
        try {
          await createWindowsObjectWithProtectedDacl(dir, "dir", winSid, aclOptions);
        } catch (error) {
          const raced = await lstat(dir).catch(() => null);
          if (!raced?.isDirectory()) {
            throw new CliError(
              `Could not create a private Windows config directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      const dirInfo = await stat(dir);
      if (!dirInfo.isDirectory()) throw new CliError(`${dir} is not a directory.`);
      await tightenWindowsAcl(dir, aclOptions);
      return;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirInfo = await stat(dir);
    if (!dirInfo.isDirectory()) throw new CliError(`${dir} is not a directory.`);
    await chmod(dir, 0o700).catch(() => {});
    return;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirInfo = await stat(dir);
  if (!dirInfo.isDirectory()) throw new CliError(`${dir} is not a directory.`);
}

/**
 * Writes a file atomically via an exclusively created private staging subdirectory and a randomized temporary file:
 * - On Windows (`win32`), `CreateDirectoryW` and `CreateFileW` (`CREATE_NEW`, `dwShareMode = 0`) supply the protected
 *   two-SID DACL (`D:P(A;;FA;;;BA)(A;;FA;;;<userSid>)`) via `SECURITY_ATTRIBUTES` at kernel creation time, and
 *   `tightenWindowsAcl` independently reads back and verifies the SDDL before any secret bytes are written.
 * - On POSIX, exclusive `0700` staging directory and `O_CREAT | O_EXCL | O_NOFOLLOW` (`0600`) file modes apply at creation.
 */
export async function writePrivateFile(path: string, content: string, aclOptions?: WindowsAclOptions): Promise<void> {
  const platform = aclOptions?.platform ?? process.platform;
  const winSid = platform === "win32" ? await resolveValidatedWindowsSid(path, aclOptions) : "";
  const dir = dirname(path);
  await ensurePrivateConfigDir(dir, aclOptions);
  const stagingDir = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.stage`;
  const temporary = join(stagingDir, `${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  if (platform === "win32") {
    try {
      await createWindowsObjectWithProtectedDacl(stagingDir, "dir", winSid, aclOptions, temporary);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      await rmdir(stagingDir).catch(() => {});
      throw new CliError(
        `Could not create a private Windows staging directory ${stagingDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    await mkdir(stagingDir, { mode: 0o700 });
  }
  try {
    await chmod(stagingDir, 0o700).catch(() => {});
    await tightenWindowsAcl(stagingDir, aclOptions);
    let handle: Awaited<ReturnType<typeof open>>;
    if (platform === "win32") {
      try {
        await tightenWindowsAcl(temporary, aclOptions);
        handle = await open(temporary, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
    } else {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
      handle = await open(temporary, flags, 0o600);
    }
    try {
      await handle.chmod(0o600).catch(() => {});
      if (platform !== "win32") await tightenWindowsAcl(temporary, aclOptions);
      await handle.writeFile(content, "utf8");
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(temporary).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    await chmod(path, 0o600).catch(() => {});
  } finally {
    await rmdir(stagingDir).catch(() => {});
  }
}

export async function saveConfig(ctx: Context, config: Config): Promise<void> {
  await writePrivateFile(configPath(ctx), `${JSON.stringify(config, null, 2)}\n`);
}

const LOCK_STALE_MS = 30_000;
const LOCK_CLAIM_STALE_MS = 750;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_WAIT_MS = 5_000;

const OWNER_FILE_RE = /^owner\.(([0-9]+)-[0-9a-f]{32})\.json$/;

function isConfirmedDeadPid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Serializes profile and credential mutations across concurrent CLI processes without pathname-rename ABA races:
 *
 * 1. Every contender prepares a private staging directory (`.config.lock.stage.<token>`) already populated with its
 *    uniquely named owner file (`owner.<token>.json`), then atomically publishes it via `rename(stagingDir, lockDir)`.
 *    `rename` onto an existing non-empty `.config.lock` atomically fails in the kernel (`ENOTEMPTY` / `EEXIST` /
 *    `EACCES`), and a live `.config.lock` is never empty at any instant.
 * 2. `.config.lock` is NEVER renamed away and NEVER recursively deleted (`rm -rf`). Release and stale-dead-owner
 *    cleanup only ever `unlink` the specific dead/owned `owner.<deadToken>.json` file (whose 128-bit token filename
 *    can never match a replacement owner's `owner.<newToken>.json`) and call non-recursive `rmdir(lockDir)`, which the
 *    OS kernel atomically rejects (`ENOTEMPTY`) whenever any live owner entry is present.
 * 3. Live processes (`isProcessAlive(pid)`) are never evicted regardless of elapsed time.
 */
export async function withConfigLock<T>(ctx: Context, action: () => Promise<T>, aclOptions?: WindowsAclOptions): Promise<T> {
  const dir = configDir(ctx);
  await ensurePrivateConfigDir(dir, aclOptions, { isConfigRoot: true });
  const lockDir = join(dir, ".config.lock");
  const exclFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const token = `${process.pid}-${randomBytes(16).toString("hex")}`;
  const ownerFilename = `owner.${token}.json`;
  const ownerPath = join(lockDir, ownerFilename);
  const deadline = Date.now() + LOCK_WAIT_MS;

  for (;;) {
    const stagingDir = join(dir, `.config.lock.stage.${token}`);
    const stagingOwner = join(stagingDir, ownerFilename);
    let acquired = false;
    try {
      await mkdir(stagingDir, { mode: 0o700 });
      const handle = await open(stagingOwner, exclFlags, 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, token })}\n`, "utf8");
      } finally {
        await handle.close().catch(() => {});
      }
      await rename(stagingDir, lockDir);
      acquired = true;
    } catch (error) {
      await unlink(stagingOwner).catch(() => {});
      await rmdir(stagingDir).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }
    if (acquired) break;

    const dirInfo = await lstat(lockDir).catch(() => null);
    if (dirInfo?.isDirectory()) {
      const entries = await readdir(lockDir).catch(() => null);
      if (entries !== null) {
        if (entries.length === 0) {
          if (Date.now() - dirInfo.mtimeMs > LOCK_CLAIM_STALE_MS) {
            await rmdir(lockDir).catch(() => {});
          }
        } else {
          // Two-phase stale recovery: inspect every entry in `.config.lock` before unlinking anything so a mixed,
          // unrecognized, unreadable, or partially live lock directory is never partially modified.
          let allConfirmedDead = true;
          const confirmedDeadPaths: string[] = [];
          for (const entry of entries) {
            const ownerMatch = OWNER_FILE_RE.exec(entry);
            if (!ownerMatch || ownerMatch[1] === undefined || ownerMatch[2] === undefined) {
              allConfirmedDead = false;
              break;
            }
            const expectedToken = ownerMatch[1];
            const expectedPid = Number(ownerMatch[2]);
            const entryPath = join(lockDir, entry);
            const entryStat = await lstat(entryPath).catch(() => null);
            if (!entryStat?.isFile() || Date.now() - entryStat.mtimeMs <= LOCK_STALE_MS) {
              allConfirmedDead = false;
              break;
            }
            const raw = await readFile(entryPath, "utf8").catch(() => null);
            if (raw === null) {
              allConfirmedDead = false;
              break;
            }
            let confirmedDead = false;
            try {
              const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
              confirmedDead =
                parsed.token === expectedToken &&
                parsed.pid === expectedPid &&
                typeof parsed.pid === "number" &&
                Number.isInteger(parsed.pid) &&
                parsed.pid > 0 &&
                isConfirmedDeadPid(parsed.pid);
            } catch {
              confirmedDead = false;
            }
            if (!confirmedDead) {
              allConfirmedDead = false;
              break;
            }
            confirmedDeadPaths.push(entryPath);
          }
          if (allConfirmedDead && confirmedDeadPaths.length === entries.length) {
            let allUnlinked = true;
            for (const deadPath of confirmedDeadPaths) {
              try {
                await unlink(deadPath);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                  allUnlinked = false;
                  break;
                }
              }
            }
            if (allUnlinked) {
              await rmdir(lockDir).catch(() => {});
            }
          }
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new CliError(`Timed out waiting for config lock ${lockDir}.`, {
        hint: "Wait for the other `isent` command to finish, or remove stale `.config.lock`.",
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(ownerPath, now, now).catch(() => {});
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    return await action();
  } finally {
    clearInterval(heartbeat);
    await unlink(ownerPath).catch(() => {});
    await rmdir(lockDir).catch(() => {});
  }
}

/** `--profile`, else ISENT_PROFILE, else the active profile. */
export function profileName(ctx: Context, config: Config, flag: string | undefined): string {
  return checkProfileName(flag ?? ctx.env.ISENT_PROFILE ?? config.activeProfile ?? DEFAULT_PROFILE);
}
