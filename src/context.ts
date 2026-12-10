import { spawn } from "node:child_process";
import { homedir, hostname } from "node:os";
import { CliError, EXIT } from "./errors";

export interface OutputStream {
  write(text: string): void;
  isTTY?: boolean;
  /** Terminal width, when a terminal. */
  columns?: number;
}

export interface ExecResult {
  /** The exit code; 127 when the command does not exist. */
  code: number;
  stdout: string;
  stderr: string;
  /** Non-null when the child was terminated by a signal (such as SIGTERM on timeout). */
  signal?: NodeJS.Signals | null;
  /** Set when process spawn/execution emitted an OS error event. */
  errorCode?: string;
}

export interface ExecOptions {
  /** Written to the command's stdin, which is then closed. Secrets go here, never in arguments. */
  input?: string;
  timeoutMs?: number;
  /** Extra environment variables merged onto `process.env` for this child process. */
  env?: Record<string, string | undefined>;
}

/** Everything the CLI touches outside itself, so tests can replace it. */
export interface Context {
  env: Record<string, string | undefined>;
  stdout: OutputStream;
  stderr: OutputStream;
  stdin: {
    isTTY?: boolean;
    /** All of stdin, for `--html -` and piped keys. */
    readAll(): Promise<string>;
  };
  /** Asks on the terminal (stderr) and reads one line; `secret` hides what is typed. */
  prompt(question: string, options?: { secret?: boolean }): Promise<string>;
  fetch: typeof globalThis.fetch;
  platform: NodeJS.Platform;
  homedir: string;
  hostname: string;
  cwd: string;
  /** Runs a program without a shell. */
  exec(command: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  now(): number;
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Aborts on Ctrl-C. */
  signal: AbortSignal;
}

export function exec(command: string, args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: options.timeoutMs ?? 15_000,
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      resolve({
        code: err.code === "ENOENT" ? 127 : 1,
        stdout: "",
        stderr: err.message || String(error),
        errorCode: err.code ?? "EEXEC",
      });
      return;
    }
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      resolve({ code: error.code === "ENOENT" ? 127 : 1, stdout, stderr: stderr || error.message, errorCode: error.code ?? "EEXEC" }),
    );
    child.on("close", (code, sig) => resolve({ code: code ?? 1, stdout, stderr, signal: sig }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function readAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a line from the terminal; with `secret`, in raw mode so nothing is echoed. */
function prompt(question: string, options: { secret?: boolean } = {}): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let value = "";
    const raw = options.secret === true && stdin.isTTY === true;
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") {
          process.stderr.write("\n");
          return finish(new CliError("Interrupted.", { exitCode: EXIT.interrupted, name: "interrupted" }));
        }
        if (char === "\r" || char === "\n") {
          if (raw) process.stderr.write("\n");
          return finish();
        }
        if (char === "\u0004") return finish();
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    if (raw) stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/** Resolves once everything written to `stream` so far has been flushed (or the stream is gone). */
export function drained(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || stream.writableEnded) return resolve();
    // Writes are flushed in order: an empty write's callback runs once all before it are out.
    stream.write("", () => resolve());
  });
}

/**
 * The one forced exit, for Ctrl-C only: waits for stdout and stderr to flush first, for up to `waitMs` (a reader
 * that never reads must not hold an interrupted process forever).
 */
export async function exitAfterDrain(code: number, waitMs: number): Promise<never> {
  const timer = new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref());
  await Promise.race([Promise.all([drained(process.stdout), drained(process.stderr)]), timer]);
  process.exit(code);
}

/**
 * The real process: stdio, environment, fetch, the OS. Ctrl-C aborts `signal`, and the command ends the normal way;
 * one that has not after 2 s, or a second Ctrl-C, exits once the output has flushed.
 */
export function nodeContext(): Context {
  const controller = new AbortController();
  process.on("SIGINT", () => {
    if (controller.signal.aborted) return void exitAfterDrain(EXIT.interrupted, 1_000);
    controller.abort();
    setTimeout(() => void exitAfterDrain(EXIT.interrupted, 5_000), 2_000).unref();
  });
  return {
    env: process.env,
    stdout: {
      write: (text) => void process.stdout.write(text),
      get isTTY() {
        return process.stdout.isTTY === true;
      },
      get columns() {
        return process.stdout.columns;
      },
    },
    stderr: {
      write: (text) => void process.stderr.write(text),
      get isTTY() {
        return process.stderr.isTTY === true;
      },
    },
    stdin: { isTTY: process.stdin.isTTY === true, readAll },
    prompt,
    fetch: globalThis.fetch.bind(globalThis),
    platform: process.platform,
    homedir: homedir(),
    hostname: hostname(),
    cwd: process.cwd(),
    exec,
    now: () => Date.now(),
    sleep,
    signal: controller.signal,
  };
}
