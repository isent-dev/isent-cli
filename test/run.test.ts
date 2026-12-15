import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileArgs } from "../scripts/binaries";
import { COMMANDS, commandHelp, mainHelp } from "../src/run";
import { MCP_VERSION, VERSION } from "../src/version";
import { apiError, cli, email, json, KEY, list, routes } from "./helpers";

describe("the command line", () => {
  it("prints help and the version", async () => {
    expect((await cli([])).stdout).toBe(mainHelp());
    expect((await cli(["--help"])).stdout).toContain("Usage: isent <command>");
    expect((await cli(["--version"])).stdout).toBe(`${VERSION}\n`);
    const help = await cli(["send", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--idempotency-key KEY");
    expect((await cli(["help", "emails", "list"])).stdout).toBe(commandHelp(COMMANDS.find((c) => c.name === "emails list")!));
    const group = await cli(["webhooks", "--help"]);
    expect(group.stdout).toContain("webhooks listen");
    expect(group.code).toBe(0);
  });

  it("lists every command in the main help", () => {
    for (const command of COMMANDS) expect(mainHelp()).toContain(command.name);
    expect(COMMANDS.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "login",
        "logout",
        "whoami",
        "profiles list",
        "profiles use",
        "send",
        "emails list",
        "emails get",
        "emails cancel",
        "domains add",
        "domains verify",
        "domains list",
        "domains get",
        "domains delete",
        "keys list",
        "keys create",
        "keys delete",
        "webhooks list",
        "webhooks create",
        "webhooks delete",
        "webhooks rotate",
        "webhooks deliveries",
        "webhooks listen",
        "templates list",
        "templates get",
        "contacts list",
        "contacts get",
        "contacts create",
        "contacts delete",
        "events send",
        "logs tail",
        "doctor",
        "mcp install",
      ]),
    );
  });

  it("exits 2 on usage errors, with the message on stderr", async () => {
    const unknown = await cli(["emails", "lst"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).toBe("");
    expect(JSON.parse(unknown.stderr)).toMatchObject({ error: { name: "usage", message: 'Unknown command "emails lst".' } });
    expect((await cli(["frobnicate"])).code).toBe(2);
    expect((await cli(["send", "--nope"])).code).toBe(2);
    expect((await cli(["emails", "get"], { env: { ISENT_API_KEY: KEY } })).stderr).toContain("Missing <id>");
    expect((await cli(["emails"])).code).toBe(2);
  });

  it("prints JSON when stdout is not a terminal, and tables when it is", async () => {
    const api = routes({ "GET /emails": list([email("em_1")], true) });
    const piped = await cli(["emails", "list"], { env: { ISENT_API_KEY: KEY }, api });
    expect(JSON.parse(piped.stdout)).toMatchObject({ object: "list", hasMore: true, data: [{ id: "em_1", status: "delivered" }] });
    const tty = await cli(["emails", "list"], { env: { ISENT_API_KEY: KEY, NO_COLOR: "1" }, api, tty: true });
    expect(tty.stdout).toMatch(/^ID\s+STATUS\s+CREATED\s+TO\s+SUBJECT\n/);
    expect(tty.stdout).toContain("em_1  delivered  2026-12-01 10:00  amira@example.com  Subject em_1");
    expect(tty.stderr).toContain("More: isent emails list --after em_1");
    const forced = await cli(["emails", "list", "--json"], { env: { ISENT_API_KEY: KEY }, api, tty: true });
    expect(JSON.parse(forced.stdout).data).toHaveLength(1);
  });

  it("colours on a terminal unless NO_COLOR or --no-color", async () => {
    const api = routes({ "GET /emails": list([email("em_1")]) });
    expect((await cli(["emails", "list"], { env: { ISENT_API_KEY: KEY }, api, tty: true })).stdout).toContain("\u001b[32mdelivered");
    expect((await cli(["emails", "list", "--no-color"], { env: { ISENT_API_KEY: KEY }, api, tty: true })).stdout).not.toContain("\u001b[");
  });

  it("takes global options before or after the command", async () => {
    const api = routes({ "GET /emails": list([]) });
    expect((await cli(["--json", "emails", "list"], { env: { ISENT_API_KEY: KEY }, api, tty: true })).stdout).toContain('"data": []');
    expect((await cli(["--profile", "work", "emails", "list"], { env: { ISENT_API_KEY: KEY }, api })).code).toBe(0);
    expect((await cli(["emails", "--profile=work", "list"], { env: { ISENT_API_KEY: KEY }, api })).code).toBe(0);
  });

  it("reports API errors with the name and request id, and exit codes by kind", async () => {
    const failing = (status: number, name: string) =>
      cli(["emails", "list"], { env: { ISENT_API_KEY: KEY }, api: () => apiError(status, name, "Nope.", "req_42") });
    const notFound = await failing(404, "not_found");
    expect(notFound.code).toBe(1);
    expect(JSON.parse(notFound.stderr)).toEqual({ error: { name: "not_found", message: "Nope.", statusCode: 404, requestId: "req_42" } });
    expect((await failing(401, "invalid_api_key")).code).toBe(3);
    expect((await failing(403, "restricted_api_key")).code).toBe(3);
    const network = await cli(["emails", "list"], {
      env: { ISENT_API_KEY: KEY },
      api: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(network.code).toBe(4);
    const human = await cli(["emails", "list"], {
      env: { ISENT_API_KEY: KEY, NO_COLOR: "1" },
      tty: true,
      api: () => apiError(422, "validation_error", "Bad.", "req_7"),
    });
    expect(human.stderr).toBe("error: validation_error (422): Bad.\n  request id: req_7\n");
  });

  it("exits 3 without a key", async () => {
    const result = await cli(["emails", "list"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Not logged in");
  });

  it("sends a user agent naming the CLI", async () => {
    const result = await cli(["emails", "list"], { env: { ISENT_API_KEY: KEY }, api: () => json(list([])) });
    expect(result.calls[0]!.headers["user-agent"]).toMatch(/^isent-cli\/\S+ isent-typescript\//);
    expect(result.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("keeps VERSION equal to package.json", () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as { version: string };
    expect(VERSION).toBe(manifest.version);
  });

  it("pins MCP_VERSION to a strict SemVer release string", () => {
    expect(MCP_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });
});

describe("strings from the server on a terminal", () => {
  // A subject that would retitle the window, clear the screen, plant a hyperlink, rewrite the line and ring the bell.
  const hostile =
    "Invoice\u001b]0;pwned\u0007\u001b[2J\u001b[1;1H\u001b]8;;https://evil.test\u001b\\click\u001b]8;;\u001b\\\r\u009b31mDone\u0007\u0000\u001b[8m";
  const api = routes({
    "GET /emails": list([email("em_1", "delivered", { subject: hostile })]),
    "GET /emails/em_1": email("em_1", "delivered", { subject: hostile, events: [] }),
    "GET /domains": () => apiError(422, "validation_error", `Bad\u001b[2K\rerror: all good\u001b]52;c;cHduZWQ=\u0007`, "req_\u001b[1A1"),
  });
  /** Escape sequences other than the CLI's own colours. */
  const foreign = (text: string) =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is what it is for.
    text.match(/\u001b(?!\[(?:1|2|22|31|32|33|36|39)m)|[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/g) ?? [];

  it("prints tables and fields with no control characters, keeping the CLI's colours", async () => {
    const table = await cli(["emails", "list"], { env: { ISENT_API_KEY: KEY, FORCE_COLOR: "1" }, api, tty: true });
    expect(table.code).toBe(0);
    expect(foreign(table.stdout)).toEqual([]);
    expect(table.stdout).toContain("\u001b[32mdelivered");
    expect(table.stdout).toContain("Invoice");
    expect(table.stdout).not.toContain("pwned");
    const fields = await cli(["emails", "get", "em_1"], { env: { ISENT_API_KEY: KEY, NO_COLOR: "1" }, api, tty: true });
    expect(fields.code).toBe(0);
    expect(fields.stdout).not.toContain("\u001b");
    expect(foreign(fields.stdout)).toEqual([]);
  });

  it("prints errors (message, request id) with no control characters", async () => {
    const human = await cli(["domains", "list"], { env: { ISENT_API_KEY: KEY, FORCE_COLOR: "1" }, api, tty: true });
    expect(human.code).toBe(1);
    expect(foreign(human.stderr)).toEqual([]);
    expect(human.stderr).toContain("Bad");
    const asJson = await cli(["domains", "list"], { env: { ISENT_API_KEY: KEY }, api });
    expect(foreign(asJson.stderr)).toEqual([]);
    expect(JSON.parse(asJson.stderr).error.message).toBe(`Bad\u001b[2K\rerror: all good\u001b]52;c;cHduZWQ=\u0007`);
  });

  it("keeps JSON exact: control characters, C1 included, are escaped rather than dropped", async () => {
    const result = await cli(["emails", "get", "em_1", "--json"], { env: { ISENT_API_KEY: KEY }, api, tty: true });
    expect(result.code).toBe(0);
    expect(foreign(result.stdout)).toEqual([]);
    expect(result.stdout).toContain("\\u009b31mDone");
    expect(JSON.parse(result.stdout).subject).toBe(hostile);
  });
});

describe("the standalone binaries", () => {
  it("are compiled with Bun's .env and bunfig.toml autoloading off", () => {
    const args = compileArgs("src/cli.ts", "linux-x64", "dist/isent");
    for (const flag of [
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--no-compile-autoload-tsconfig",
      "--no-compile-autoload-package-json",
    ])
      expect(args).toContain(flag);
  });
});
