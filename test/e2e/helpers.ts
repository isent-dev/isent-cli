import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const root = join(__dirname, "../..");
const cliEntry = join(__dirname, "../../src/cli.ts");

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** Prism mocking the OpenAPI document: it validates every request and answers from the schemas. */
export async function startPrism(): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const prism = spawn(
    join(root, "node_modules/.bin/prism"),
    ["mock", "--host", "127.0.0.1", "--port", String(port), join(root, "openapi/isent.openapi.json")],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await new Promise<void>((resolve, reject) => {
    let log = "";
    const onData = (chunk: Buffer) => {
      log += chunk.toString();
      if (log.includes("Prism is listening")) resolve();
    };
    prism.stdout?.on("data", onData);
    prism.stderr?.on("data", onData);
    prism.once("exit", (code) => reject(new Error(`Prism exited (${code}):\n${log}`)));
  });
  return { url: `http://127.0.0.1:${port}`, stop: () => prism.kill() };
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The CLI as a process, with a fresh config directory and the file credential store: `bun src/cli.ts`, or the
 * compiled binary at ISENT_CLI_BIN (`ISENT_CLI_BIN=dist/bin/isent-0.0.0-darwin-arm64/isent bun run test:e2e`).
 */
export function spawnCli(
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): ChildProcess & { done: Promise<Finished>; stdoutText: () => string } {
  const config = mkdtempSync(join(tmpdir(), "isent-cli-e2e-"));
  const binary = process.env.ISENT_CLI_BIN;
  const child = spawn(binary ?? "bun", binary ? args : [cliEntry, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: config, ISENT_CONFIG_DIR: config, ISENT_CREDENTIAL_STORE: "file", NO_COLOR: "1", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin?.end(stdin ?? "");
  const done = new Promise<Finished>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  return Object.assign(child, { done, stdoutText: () => stdout });
}

export async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}
