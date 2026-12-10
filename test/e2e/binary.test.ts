import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileArgs } from "../../scripts/binaries";

// The standalone binary, built the way the release builds it, for this machine.
const target = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

let server: Server;
let port = 0;
let requests = 0;
let binary: string;

beforeAll(async () => {
  server = createServer((_, response) => {
    requests++;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ object: "list", has_more: false, data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  binary = join(temp("isent-cli-binary-"), process.platform === "win32" ? "isent.exe" : "isent");
  execFileSync("bun", compileArgs(join(__dirname, "../../src/cli.ts"), target, binary), { stdio: "ignore" });
}, 120_000);
afterAll(() => server?.close());

describe("the standalone binary", () => {
  it("reads neither .env nor bunfig.toml from the folder it runs in", async () => {
    const folder = temp("isent-cli-planted-");
    // What a cloned repository or a downloads folder could hold: another API, a key for it, and code to preload.
    writeFileSync(join(folder, ".env"), `ISENT_BASE_URL=http://127.0.0.1:${port}/v1\nISENT_API_KEY=is_test_planted0123456789\n`);
    writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(folder, "preload.ts"), 'require("node:fs").writeFileSync("preloaded", "yes");\n');
    const config = temp("isent-cli-config-");
    // Not spawnSync: the mock API in this process must be able to answer.
    const child = spawn(binary, ["emails", "list", "--json"], {
      cwd: folder,
      env: { PATH: process.env.PATH ?? "", HOME: config, ISENT_CONFIG_DIR: config, ISENT_CREDENTIAL_STORE: "file" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdout.resume();
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(requests).toBe(0);
    expect(code).toBe(3);
    expect(JSON.parse(stderr).error.name).toBe("missing_api_key");
    expect(existsSync(join(folder, "preloaded"))).toBe(false);
  });
});
