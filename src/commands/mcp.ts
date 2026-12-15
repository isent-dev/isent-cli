import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bool, type Command, confirm, list, str } from "../command";
import {
  checkProfileName,
  configDir,
  hasPrivateFilePermissions,
  isValidProfileName,
  type WindowsAclOptions,
  writePrivateFile,
} from "../config";
import type { Context } from "../context";
import { maskKey } from "../credentials";
import { diffLines, formatDiff } from "../diff";
import { CliError, usage } from "../errors";
import { requireSession } from "../session";
import { apiBaseUrl } from "../urls";
import { MCP_VERSION } from "../version";
import { workspaceSession } from "../workspace-auth";

export type McpClientId = "claude" | "cursor" | "vscode";

export interface McpTarget {
  id: McpClientId;
  label: string;
  /** The config file. */
  path: string;
  /** The object holding the servers: `mcpServers`, or `servers` in VS Code. */
  key: "mcpServers" | "servers";
}

const SERVER_NAME = "isent";

/** isent-mcp's tool groups (`TOOL_GROUPS` in isent-dev/isent-mcp src/tools/select.ts). */
export const MCP_TOOL_GROUPS = [
  "send",
  "emails",
  "receiving",
  "domains",
  "contacts",
  "templates",
  "broadcasts",
  "webhooks",
  "api_keys",
  "suppressions",
] as const;

/** The names in an `--enable` value that isent-mcp would not know: it reads them as this does, and exits on any. */
export function unknownToolGroups(value: string): string[] {
  return value.split(/[\s,]+/).filter((raw) => raw && !["all", ...MCP_TOOL_GROUPS].includes(raw.toLowerCase().replace(/-/g, "_")));
}

/** Where each client keeps its user-wide MCP config, on this system. */
export function mcpTargets(ctx: Context): McpTarget[] {
  const appData = ctx.env.APPDATA ?? join(ctx.homedir, "AppData", "Roaming");
  const xdg = ctx.env.XDG_CONFIG_HOME || join(ctx.homedir, ".config");
  const support =
    ctx.platform === "darwin" ? join(ctx.homedir, "Library", "Application Support") : ctx.platform === "win32" ? appData : xdg;
  return [
    { id: "claude", label: "Claude Desktop", path: join(support, "Claude", "claude_desktop_config.json"), key: "mcpServers" },
    { id: "cursor", label: "Cursor", path: join(ctx.homedir, ".cursor", "mcp.json"), key: "mcpServers" },
    { id: "vscode", label: "VS Code", path: join(support, "Code", "User", "mcp.json"), key: "servers" },
  ];
}

/** The npm package the entry runs: isent-mcp at the version this CLI was built with, never whatever is newest. */
export const MCP_PACKAGE = `isent-mcp@${MCP_VERSION}`;

/**
 * Shell-free Windows launcher for `npx`: runs directly under `node.exe` and spawns `npx-cli.js` (or Volta's native
 * `npx.exe`) with `shell: false`, so every flag after `--` is passed strictly as argv data without `cmd.exe` parsing.
 */
export const WINDOWS_NPX_BOOTSTRAP = [
  'const{spawn}=require("node:child_process"),{existsSync}=require("node:fs"),{dirname,join}=require("node:path");',
  "const dir=dirname(process.execPath),",
  'bundled=join(dir,"node_modules","npm","bin","npx-cli.js"),',
  'exe=join(dir,"npx.exe"),',
  'app=process.env.APPDATA&&/^[A-Za-z]:[\\\\/]/.test(process.env.APPDATA)?join(process.env.APPDATA,"npm","node_modules","npm","bin","npx-cli.js"):"";',
  "const cli=[bundled,app].find((p)=>p&&existsSync(p));",
  'if(!cli&&!existsSync(exe)){process.stderr.write("isent-mcp: could not locate npx-cli.js or npx.exe next to node.exe\\n");process.exit(1);}',
  'const opts={stdio:"inherit",shell:false,windowsHide:true};',
  "const child=cli?spawn(process.execPath,[cli,...process.argv.slice(1)],opts):spawn(exe,process.argv.slice(1),opts);",
  'for(const sig of["SIGINT","SIGTERM"])process.on(sig,()=>{try{child.kill(sig);}catch{}});',
  'child.on("error",(e)=>{process.stderr.write("isent-mcp: "+e.message+"\\n");process.exit(1);});',
  'child.on("exit",(c,s)=>{if(s)process.kill(process.pid,s);else process.exit(c??1);});',
].join("");

/**
 * The client starts the pinned package with the selected connection's environment.
 * API-key entries pin their base URL. Workspace entries pin the app origin and CLI session directory.
 */
export function serverEntry(ctx: Context, target: McpTarget, env: Record<string, string>, flags: string[]): Record<string, unknown> {
  // Windows clients spawn without a shell, and npx is a .cmd there; launch via node.exe directly without cmd.exe.
  const [command, args] =
    ctx.platform === "win32"
      ? ["node", ["-e", WINDOWS_NPX_BOOTSTRAP, "--", "-y", MCP_PACKAGE, ...flags]]
      : ["npx", ["-y", MCP_PACKAGE, ...flags]];
  return {
    ...(target.key === "servers" && { type: "stdio" }),
    command,
    args,
    env,
  };
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Every API key in a text, masked. */
export const maskKeys = (text: string): string => text.replace(/is_(live|test)_[A-Za-z0-9_-]+/g, (key) => maskKey(key));

const SAFE_STANDALONE_ARGS = new Set(["/c", "--", "npx", "-y", "--yes", "isent-mcp", "--read-only", "--allow-destructive"]);
const SAFE_TYPES = new Set(["stdio", "sse", "http", "streamable-http"]);
const SAFE_COMMANDS = new Set(["npx", "cmd", "cmd.exe", "bunx", "node", "bun", "isent-mcp"]);
const SAFE_QUERY_KEYS = new Set(["read_only", "allow_destructive", "enable"]);
const SAFE_ENV_KEYS = new Set([
  "ISENT_API_KEY",
  "ISENT_BASE_URL",
  "ISENT_APP_URL",
  "ISENT_CONFIG_DIR",
  "ISENT_MCP_ENABLE",
  "ISENT_MCP_READ_ONLY",
  "ISENT_MCP_ALLOW_DESTRUCTIVE",
  "ISENT_MCP_ALLOWED_FILE_DIRS",
]);
const SAFE_HEADER_KEYS = new Set(["authorization", "x-api-key"]);
const SEMVER_NUM = "(?:0|[1-9]\\d*)";
const SEMVER_PRE = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SAFE_MCP_PACKAGE_SPEC = new RegExp(
  `^isent-mcp@(?:latest|${SEMVER_NUM}\\.${SEMVER_NUM}\\.${SEMVER_NUM}(?:-(?:${SEMVER_PRE})(?:\\.${SEMVER_PRE})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?)$`,
);
const SAFE_BOOL_VALUE = /^(?:0|1|true|false)$/i;

function isValidGroupList(value: string): boolean {
  return value.trim().length > 0 && !/is_(?:live|test)_/.test(value) && unknownToolGroups(value).length === 0;
}

function isSafeQueryParam(key: string, value: string): boolean {
  if (/is_(?:live|test)_/.test(value)) return false;
  if (key === "read_only" || key === "allow_destructive") return SAFE_BOOL_VALUE.test(value);
  if (key === "enable") return isValidGroupList(value);
  return false;
}

const SAFE_URL_PATHS = new Set(["/", "/mcp", "/api/mcp", "/v1", "/v1/"]);

function sanitizePreviewPathname(pathname: string): string {
  if (pathname === "/") return "";
  return SAFE_URL_PATHS.has(pathname) ? pathname.replace(/\/$/, "") : "/<redacted-path>";
}

function sanitizePreviewUrl(raw: string, allowSafeQuery = true): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "<redacted-url>";
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    const safePath = sanitizePreviewPathname(parsed.pathname);
    if (!allowSafeQuery) return `${parsed.origin}${safePath}`;
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!SAFE_QUERY_KEYS.has(k)) continue;
      params.append(k, isSafeQueryParam(k, v) ? v : "<redacted>");
    }
    const qs = params.toString();
    return `${parsed.origin}${safePath}${qs ? `?${qs}` : ""}`;
  } catch {
    return "<redacted-url>";
  }
}

function sanitizePreviewEnvValue(key: string, value: string): string {
  if (/^is_(?:live|test)_[A-Za-z0-9_-]+$/.test(value)) return maskKey(value);
  if (key === "ISENT_BASE_URL" || key === "ISENT_APP_URL") return sanitizePreviewUrl(value, false);
  if (key === "ISENT_MCP_READ_ONLY" || key === "ISENT_MCP_ALLOW_DESTRUCTIVE") {
    return SAFE_BOOL_VALUE.test(value) ? value : "<redacted>";
  }
  if (key === "ISENT_MCP_ENABLE") {
    return isValidGroupList(value) ? value : "<redacted>";
  }
  return "<redacted>";
}

function sanitizePreviewArgs(args: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  let pendingFlag: "redact" | "enable" | "workspace" | null = null;
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    if (typeof item !== "string") {
      out.push("<redacted>");
      pendingFlag = null;
      continue;
    }
    if (pendingFlag === "enable") {
      out.push(isValidGroupList(item) ? item : "<redacted>");
      pendingFlag = null;
      continue;
    }
    if (pendingFlag === "redact") {
      out.push("<redacted>");
      pendingFlag = null;
      continue;
    }
    if (pendingFlag === "workspace") {
      out.push(isValidProfileName(item) && !/^is_(live|test|oat|ort)_/.test(item) ? item : "<redacted>");
      pendingFlag = null;
      continue;
    }
    if (item === "-e" && args[i + 1] === WINDOWS_NPX_BOOTSTRAP) {
      out.push("-e", WINDOWS_NPX_BOOTSTRAP);
      i += 1;
      continue;
    }
    if (SAFE_STANDALONE_ARGS.has(item) || SAFE_MCP_PACKAGE_SPEC.test(item)) {
      out.push(item);
      continue;
    }
    if (item === "--enable") {
      out.push(item);
      pendingFlag = "enable";
      continue;
    }
    if (item === "--workspace") {
      out.push(item);
      pendingFlag = "workspace";
      continue;
    }
    if (item.startsWith("--enable=")) {
      const val = item.slice("--enable=".length);
      out.push(`--enable=${isValidGroupList(val) ? val : "<redacted>"}`);
      continue;
    }
    if (item === "--allowed-file-dirs") {
      out.push(item);
      pendingFlag = "redact";
      continue;
    }
    if (item.startsWith("--allowed-file-dirs=")) {
      out.push("--allowed-file-dirs=<redacted>");
      continue;
    }
    if (item.startsWith("-")) {
      out.push("<redacted>");
      if (!item.includes("=")) pendingFlag = "redact";
      continue;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(item)) {
      out.push(sanitizePreviewUrl(item));
      continue;
    }
    if (/^is_(?:live|test)_[A-Za-z0-9_-]+$/.test(item)) {
      out.push(maskKey(item));
      continue;
    }
    out.push("<redacted>");
  }
  return out;
}

/**
 * Redacts an MCP server entry for terminal preview using closed-world allowlists for top-level fields, CLI flags, URL
 * query names, headers, and environment keys: never touches or prints sibling MCP servers, omits unrecognized query,
 * flag, header, env, and top-level field names, masks isent API keys, and redacts unrecognized values.
 */
function sanitizePreviewEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "<redacted>";
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
    if (key === "type") {
      out[key] = typeof value === "string" && SAFE_TYPES.has(value) ? value : "<redacted>";
    } else if (key === "command") {
      out[key] = typeof value === "string" && SAFE_COMMANDS.has(value) ? value : "<redacted>";
    } else if (key === "url") {
      out[key] = typeof value === "string" ? sanitizePreviewUrl(value) : "<redacted>";
    } else if (key === "args") {
      out[key] = Array.isArray(value) ? sanitizePreviewArgs(value) : "<redacted>";
    } else if (key === "env" || key === "headers") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const sanitized: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (key === "env" && !SAFE_ENV_KEYS.has(k)) continue;
          if (key === "headers" && !SAFE_HEADER_KEYS.has(k.toLowerCase())) continue;
          if (typeof v !== "string") sanitized[k] = "<redacted>";
          else if (key === "env") sanitized[k] = sanitizePreviewEnvValue(k, v);
          else sanitized[k] = /^is_(?:live|test)_[A-Za-z0-9_-]+$/.test(v) ? maskKey(v) : "<redacted>";
        }
        out[key] = sanitized;
      } else {
        out[key] = "<redacted>";
      }
    }
  }
  return out;
}

const previewBlock = (containerKey: string, currentEntry: unknown): string => {
  if (currentEntry === undefined) return "";
  return `${maskKeys(JSON.stringify({ [containerKey]: { [SERVER_NAME]: sanitizePreviewEntry(currentEntry) } }, null, 2))}\n`;
};

const hasComments = (text: string) => /^\s*\/\/|\/\*/m.test(text.replace(/"(?:[^"\\]|\\.)*"/g, '""'));

interface Plan {
  target: McpTarget;
  state: "create" | "update" | "unchanged" | "skip";
  before: string;
  after: string;
  previewBefore: string;
  previewAfter: string;
  reason?: string;
}

async function plan(target: McpTarget, entry: Record<string, unknown>, aclOptions?: WindowsAclOptions): Promise<Plan> {
  let before = "";
  let fileExists = false;
  try {
    before = await readFile(target.path, "utf8");
    fileExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliError(`Could not read ${target.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let config: Record<string, unknown> = {};
  if (before.trim()) {
    if (hasComments(before)) {
      return {
        target,
        state: "skip",
        before,
        after: before,
        previewBefore: "",
        previewAfter: "",
        reason: "it has comments, which rewriting would lose",
      };
    }
    try {
      const parsed: unknown = JSON.parse(before);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      config = parsed as Record<string, unknown>;
    } catch {
      return { target, state: "skip", before, after: before, previewBefore: "", previewAfter: "", reason: "it is not valid JSON" };
    }
  } else if (fileExists) {
    return { target, state: "skip", before, after: before, previewBefore: "", previewAfter: "", reason: "it is not valid JSON" };
  }
  const servers = Object.hasOwn(config, target.key) ? config[target.key] : undefined;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) {
    return {
      target,
      state: "skip",
      before,
      after: before,
      previewBefore: "",
      previewAfter: "",
      reason: `"${target.key}" is not a JSON object`,
    };
  }
  const next = {
    ...config,
    [target.key]: { ...(servers as Record<string, unknown> | undefined), [SERVER_NAME]: entry },
  };
  const after = `${JSON.stringify(next, null, 2)}\n`;
  const current = (servers as Record<string, unknown> | undefined)?.[SERVER_NAME];
  if (JSON.stringify(current) === JSON.stringify(entry)) {
    if (await hasPrivateFilePermissions(target.path, aclOptions)) {
      return { target, state: "unchanged", before, after: before, previewBefore: "", previewAfter: "" };
    }
    return {
      target,
      state: "update",
      before,
      after: before,
      previewBefore: previewBlock(target.key, current),
      previewAfter: previewBlock(target.key, entry),
      reason: "permissions need tightening to owner-only",
    };
  }
  return {
    target,
    state: before.trim() ? "update" : "create",
    before,
    after,
    previewBefore: previewBlock(target.key, current),
    previewAfter: previewBlock(target.key, entry),
  };
}

export const mcpInstall: Command = {
  name: "mcp install",
  summary: "Add the isent MCP server to Claude Desktop, Cursor and VS Code.",
  options: {
    client: {
      type: "string",
      multiple: true,
      value: "CLIENT",
      description: "claude, cursor, vscode or all (default: the ones installed).",
    },
    workspace: { type: "string", value: "PROFILE", description: "Use a profile connected by isent workspace login." },
    enable: {
      type: "string",
      value: "GROUPS",
      description: "Also give it these tool groups, e.g. webhooks,api_keys (isent-mcp --help lists them; all for every group).",
    },
    "read-only": { type: "boolean", description: "Give the server only the tools that change nothing." },
    "allow-destructive": { type: "boolean", description: "Also give it deletes, cancels and secret rotation, in the groups it has." },
    "allowed-file-dirs": { type: "string", value: "DIRS", description: "Directories it may attach files from (macOS and Linux)." },
    yes: { type: "boolean", short: "y", description: "Write without asking." },
  },
  details: "Shows the changes with keys masked and asks before writing. Restart the client afterward.",
  async run(input) {
    const { ctx, out, flags, values } = input;
    const all = mcpTargets(ctx);
    const requested = list(values, "client");
    for (const id of requested) {
      if (id !== "all" && !all.some((t) => t.id === id)) throw usage(`Unknown client "${id}".`, "Clients: claude, cursor, vscode, all.");
    }
    let targets: McpTarget[];
    if (requested.includes("all")) targets = all;
    else if (requested.length) targets = all.filter((t) => requested.includes(t.id));
    else {
      targets = [];
      for (const target of all) if (await exists(dirname(target.path))) targets.push(target);
      if (targets.length === 0)
        throw usage("Found none of Claude Desktop, Cursor or VS Code.", "Choose with --client claude|cursor|vscode.");
    }

    const workspace = str(values, "workspace");
    if (workspace !== undefined && (values.enable !== undefined || values["allowed-file-dirs"] !== undefined)) {
      throw usage("--workspace cannot be combined with --enable or --allowed-file-dirs.");
    }
    const unknownGroups = unknownToolGroups(str(values, "enable") ?? "");
    if (unknownGroups.length) {
      throw usage(
        `Unknown tool group ${unknownGroups.map((name) => `"${name}"`).join(", ")}.`,
        `Groups: ${MCP_TOOL_GROUPS.join(", ")}, or all.`,
      );
    }

    if (ctx.platform === "win32" && values["allowed-file-dirs"] !== undefined) {
      throw usage(
        "--allowed-file-dirs is supported on macOS and Linux only (isent-mcp disables local file attachments on Windows).",
        "Pass base64 attachment content to emails_send instead.",
      );
    }

    let serverEnv: Record<string, string>;
    let authSummary: { workspace: string } | { key: string };
    if (workspace !== undefined) {
      const profile = checkProfileName(workspace);
      const session = await workspaceSession(ctx, profile);
      serverEnv = { ISENT_APP_URL: session.origin, ISENT_CONFIG_DIR: resolve(configDir(ctx)) };
      authSummary = { workspace: profile };
    } else {
      const session = await requireSession(ctx, flags);
      serverEnv = { ISENT_API_KEY: session.key, ISENT_BASE_URL: apiBaseUrl(ctx) };
      authSummary = { key: maskKey(session.key) };
    }
    const serverFlags = [
      ...(workspace !== undefined ? ["--workspace", workspace] : []),
      ...(str(values, "enable") ? ["--enable", str(values, "enable") as string] : []),
      ...(bool(values, "read-only") ? ["--read-only"] : []),
      ...(bool(values, "allow-destructive") ? ["--allow-destructive"] : []),
      ...(str(values, "allowed-file-dirs") ? ["--allowed-file-dirs", str(values, "allowed-file-dirs") as string] : []),
    ];
    const plans = await Promise.all(targets.map((target) => plan(target, serverEntry(ctx, target, serverEnv, serverFlags))));

    // What would change, for a person to read: on stderr, keys masked, always.
    for (const p of plans) {
      const head = `${out.c.bold(p.target.label)} ${out.c.dim(p.target.path)}`;
      if (p.state === "unchanged") out.note(`${head}\n  ${out.c.dim("already set up")}`);
      else if (p.state === "skip") {
        out.note(`${head}\n  ${out.c.yellow(`skipped: ${p.reason}`)}. Add this under "${p.target.key}" yourself:`);
        out.note(
          maskKeys(JSON.stringify({ [SERVER_NAME]: sanitizePreviewEntry(serverEntry(ctx, p.target, serverEnv, serverFlags)) }, null, 2)),
        );
      } else if (p.reason) {
        out.note(`${head}\n  ${out.c.yellow(p.reason)}`);
      } else {
        out.note(`${head}${p.state === "create" ? out.c.dim(" (new file)") : ""}`);
        for (const line of formatDiff(diffLines(p.previewBefore, p.previewAfter))) {
          out.note(line.startsWith("+") ? out.c.green(line) : line.startsWith("-") ? out.c.red(line) : out.c.dim(line));
        }
      }
      out.note();
    }

    const changes = plans.filter((p) => p.state === "create" || p.state === "update");
    if (changes.length) {
      const question = `Write ${changes.length === 1 ? "this change" : `these ${changes.length} changes`}?`;
      const keyNote =
        "key" in authSummary ? ` The key is stored in plain text in ${changes.length === 1 ? "that file" : "those files"}.` : "";
      await confirm(input, question + keyNote);
      for (const p of changes) await writePrivateFile(p.target.path, p.after);
    }
    const summary = {
      ...authSummary,
      written: changes.map((p) => ({ client: p.target.id, path: p.target.path })),
      unchanged: plans.filter((p) => p.state === "unchanged").map((p) => ({ client: p.target.id, path: p.target.path })),
      skipped: plans.filter((p) => p.state === "skip").map((p) => ({ client: p.target.id, path: p.target.path, reason: p.reason })),
    };
    out.result(summary, () => {
      for (const p of changes) out.line(`${out.c.green("✓")} ${p.target.label}: ${p.target.path}`);
      if (changes.length) out.line(out.c.dim(`Restart ${changes.map((p) => p.target.label).join(", ")} to load the isent tools.`));
      else if (!summary.skipped.length) out.line("Nothing to change.");
    });
  },
};
