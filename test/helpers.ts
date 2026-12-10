import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, ExecResult } from "../src/context";
import { run } from "../src/run";

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  /** The request's `redirect` mode, when it set one. */
  redirect?: RequestRedirect;
  signal?: AbortSignal;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const apiError = (status: number, name: string, message: string, requestId = "req_test") =>
  json({ statusCode: status, name, message }, status, { "x-request-id": requestId });

/** Routes by "METHOD /path" (path after /v1, without the query); unmatched requests answer 404. */
export function routes(table: Record<string, Handler | unknown>): Handler {
  return (call) => {
    const path = call.url.pathname.replace(/^\/v1/, "");
    const entry = table[`${call.method} ${path}`];
    if (entry === undefined) return apiError(404, "not_found", `No route ${call.method} ${path}`);
    return typeof entry === "function" ? (entry as Handler)(call) : json(entry);
  };
}

export interface ExecCall {
  command: string;
  args: readonly string[];
  input?: string;
  env?: Record<string, string | undefined>;
}

export interface TestOptions {
  env?: Record<string, string | undefined>;
  api?: Handler;
  exec?: (call: ExecCall) => ExecResult | Promise<ExecResult>;
  /** stdin content (not a terminal). */
  stdin?: string;
  /** stdin and stdout are terminals; prompts answer from `answers`. */
  tty?: boolean;
  answers?: string[];
  platform?: NodeJS.Platform;
  home?: string;
  cwd?: string;
  /** Called on each sleep; return true to abort (Ctrl-C). */
  onSleep?: (count: number, ms: number) => boolean | undefined;
  now?: () => number;
}

export interface TestRun {
  code: number;
  stdout: string;
  stderr: string;
  calls: Call[];
  execs: ExecCall[];
  prompts: string[];
  sleeps: number[];
  ctx: Context;
}

export const tempDir = (prefix = "isent-cli-test-") => mkdtempSync(join(tmpdir(), prefix));

/** A folder holding executable stand-ins for `names` (never run: tests replace exec), to put on PATH. */
export function fakeBin(...names: string[]): string {
  const dir = tempDir("isent-cli-bin-");
  for (const name of names) writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}

/** A context with a temporary config directory, a mock API and no real OS calls. */
export function testContext(options: TestOptions = {}) {
  const home = options.home ?? tempDir();
  const calls: Call[] = [];
  const execs: ExecCall[] = [];
  const prompts: string[] = [];
  const sleeps: number[] = [];
  const answers = [...(options.answers ?? [])];
  let stdout = "";
  let stderr = "";
  const controller = new AbortController();
  const api = options.api ?? (() => apiError(500, "internal_server_error", "no api in this test"));
  const ctx: Context = {
    env: {
      ISENT_CONFIG_DIR: join(home, "config"),
      ISENT_BASE_URL: "https://api.test/v1",
      ISENT_APP_URL: "https://app.test",
      ...options.env,
    },
    stdout: {
      write: (t) => {
        stdout += t;
      },
      isTTY: options.tty === true,
      columns: 200,
    },
    stderr: {
      write: (t) => {
        stderr += t;
      },
      isTTY: options.tty === true,
    },
    stdin: { isTTY: options.tty === true, readAll: async () => options.stdin ?? "" },
    prompt: async (question) => {
      prompts.push(question);
      return answers.shift() ?? "";
    },
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      let body: unknown;
      if (typeof init.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const call: Call = { method: init.method ?? "GET", url, headers, body, redirect: init.redirect, signal: init.signal ?? undefined };
      calls.push(call);
      return api(call);
    }) as typeof fetch,
    platform: options.platform ?? "linux",
    homedir: home,
    hostname: "test-host",
    cwd: options.cwd ?? home,
    exec: async (command, args, execOptions) => {
      const call: ExecCall = execOptions?.env
        ? { command, args, input: execOptions?.input, env: execOptions.env }
        : { command, args, input: execOptions?.input };
      execs.push(call);
      return options.exec ? options.exec(call) : { code: 127, stdout: "", stderr: `${command}: not found` };
    },
    now: options.now ?? (() => Date.now()),
    sleep: async (ms) => {
      sleeps.push(ms);
      if (options.onSleep?.(sleeps.length, ms)) controller.abort();
    },
    signal: controller.signal,
  };
  return { ctx, calls, execs, prompts, sleeps, home, out: () => ({ stdout, stderr }) };
}

/** Runs a command line in a test context. Options default to the file credential store on Linux. */
export async function cli(argv: string[], options: TestOptions = {}): Promise<TestRun> {
  const t = testContext({ ...options, env: { ISENT_CREDENTIAL_STORE: "file", ...options.env } });
  const code = await run(argv, t.ctx);
  return { code, ...t.out(), calls: t.calls, execs: t.execs, prompts: t.prompts, sleeps: t.sleeps, ctx: t.ctx };
}

export const KEY = "is_test_0123456789abcdef";
export const LIVE_KEY = "is_live_0123456789abcdef";

export const list = <T>(data: T[], hasMore = false) => ({ object: "list", has_more: hasMore, data });

export const email = (id: string, status = "delivered", extra: Record<string, unknown> = {}) => ({
  object: "email",
  id,
  from: "Acme <hello@mail.acme.com>",
  to: ["amira@example.com"],
  cc: [],
  bcc: [],
  reply_to: [],
  subject: `Subject ${id}`,
  tags: [],
  attachments: [],
  status,
  last_event: status,
  broadcast_id: null,
  template_id: null,
  created_at: "2026-12-01T10:00:00.000Z",
  scheduled_at: null,
  sent_at: "2026-12-01T10:00:01.000Z",
  error: null,
  ...extra,
});

/** Serves `items`, kept oldest first, as the API lists them: newest first, `limit` per page, `after` a cursor. */
export function newestFirst(items: readonly { id: string }[], url: URL) {
  const newest = [...items].reverse();
  const limit = Number(url.searchParams.get("limit") ?? 20);
  const after = url.searchParams.get("after");
  const start = after ? newest.findIndex((item) => item.id === after) + 1 : 0;
  return list(newest.slice(start, start + limit), start + limit < newest.length);
}
