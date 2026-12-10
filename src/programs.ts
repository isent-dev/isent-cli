import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { Context, ExecOptions, ExecResult } from "./context";

/** The system programs the CLI runs: the keychains' tools and the browser openers. */
export type Program = "security" | "open" | "powershell" | "rundll32" | "secret-tool" | "xdg-open";

/** `%SystemRoot%` (C:\Windows when unset or not a drive-qualified absolute path). */
export function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return root && win32.isAbsolute(root) && /^[A-Za-z]:[\\/]/.test(root) ? root : "C:\\Windows";
}

function systemRoot(ctx: Context): string {
  return windowsSystemRoot(ctx.env);
}

/**
 * The first executable `name` in an absolute PATH entry. Empty and relative entries (`.`, `bin`) are skipped, so the
 * current folder is never searched.
 */
export function findOnPath(ctx: Context, name: string): string | null {
  const rawPath = ctx.env.PATH ?? "";
  const dirs = process.platform === "win32" ? rawPath.split(/;|:(?![\\/])/) : rawPath.split(posix.delimiter);
  for (const dir of dirs) {
    const isValidAbs = process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(dir) : posix.isAbsolute(dir);
    if (!isValidAbs) continue;
    const candidate = process.platform === "win32" ? win32.join(dir, name) : posix.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

/**
 * The absolute path of a system program, so nothing is ever resolved from the current folder (Windows searches it
 * first for a bare name). macOS and Windows ship theirs at fixed paths; on Linux and the BSDs `secret-tool` and
 * `xdg-open` live wherever the distribution puts them, so they come from PATH. Null when there is none.
 */
export function program(ctx: Context, name: Program): string | null {
  switch (name) {
    case "security":
    case "open":
      return `/usr/bin/${name}`;
    case "powershell":
      return win32.join(systemRoot(ctx), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    case "rundll32":
      return win32.join(systemRoot(ctx), "System32", "rundll32.exe");
    default:
      return findOnPath(ctx, name);
  }
}

/** Runs a system program by its absolute path; a missing one answers like `exec` does (127). */
export function runProgram(ctx: Context, name: Program, args: readonly string[], options?: ExecOptions): Promise<ExecResult> {
  const path = program(ctx, name);
  if (!path) return Promise.resolve({ code: 127, stdout: "", stderr: `${name}: not found`, errorCode: "ENOENT" });
  return ctx.exec(path, args, options);
}
