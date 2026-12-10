import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The built CLI on Node: what users run. Exiting with process.exit while stdout still held unread output dropped
// all but the first 64 KiB of a large answer when a slow reader was on the other end of the pipe.
const cli = join(__dirname, "../../dist/cli.js");
const MiB = 1024 * 1024;
const big = "x".repeat(2 * MiB);

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  if (!existsSync(cli)) throw new Error("Build the CLI first: bun run --filter isent-cli build");
  server = createServer((request, response) => {
    if (request.url?.endsWith("/emails/em_big")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "email", id: "em_big", status: "delivered", html: big }));
    } else {
      response.writeHead(422, { "content-type": "application/json", "x-request-id": "req_big" });
      response.end(JSON.stringify({ statusCode: 422, name: "validation_error", message: `Too long: ${big}` }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(() => server?.close());

/** Reads a stream the way a slow consumer does: nothing for a while, then a chunk at a time with pauses. */
function slowRead(stream: NodeJS.ReadableStream, startAfterMs: number): Promise<string> {
  stream.pause();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    setTimeout(() => {
      stream.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        stream.pause();
        setTimeout(() => stream.resume(), 2);
      });
      stream.resume();
    }, startAfterMs);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function run(args: string[]): { child: ChildProcess; code: Promise<number | null> } {
  const config = mkdtempSync(join(tmpdir(), "isent-cli-output-"));
  const child = spawn(process.env.NODE_BINARY ?? "node", [cli, ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: config,
      ISENT_CONFIG_DIR: config,
      ISENT_CREDENTIAL_STORE: "file",
      ISENT_API_KEY: "is_test_output0123456789",
      ISENT_BASE_URL: baseUrl,
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { child, code: new Promise((resolve) => child.on("close", (code) => resolve(code))) };
}

describe("large output through a slow pipe (built CLI on Node)", () => {
  it("delivers all of a 2 MiB answer on stdout, then exits 0", async () => {
    const { child, code } = run(["emails", "get", "em_big", "--json"]);
    const [stdout, stderr] = await Promise.all([slowRead(child.stdout!, 1_500), slowRead(child.stderr!, 0)]);
    expect(await code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.length).toBeGreaterThan(2 * MiB);
    expect(JSON.parse(stdout)).toMatchObject({ id: "em_big", html: big });
  }, 60_000);

  it("delivers all of a 2 MiB error on stderr, then exits 1", async () => {
    const { child, code } = run(["emails", "get", "em_error", "--json"]);
    const [stdout, stderr] = await Promise.all([slowRead(child.stdout!, 0), slowRead(child.stderr!, 1_500)]);
    expect(await code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr.length).toBeGreaterThan(2 * MiB);
    expect(stderr).toContain(big);
    expect(stderr).toContain("req_big");
  }, 60_000);
});
