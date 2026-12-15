import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyWebhook } from "@isent/isent";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_GROUPS, WINDOWS_NPX_BOOTSTRAP } from "../src/commands/mcp";
import { hasPrivateFilePermissions, windowsSystemExecutable, writePrivateFile } from "../src/config";
import { diffLines, formatDiff } from "../src/diff";
import { run } from "../src/run";
import { MCP_VERSION } from "../src/version";
import { apiError, type Call, cli, json, KEY, LIVE_KEY, list, newestFirst, routes, tempDir, testContext } from "./helpers";

const env = { ISENT_API_KEY: KEY };
/** The isent-mcp `mcp install` writes: pinned to the version this CLI was built with. */
const MCP = `isent-mcp@${MCP_VERSION}`;

describe("doctor", () => {
  const domain = (id: string, status: string) => ({
    object: "domain",
    id,
    name: `${id}.acme.com`,
    status,
    region: "us-east-1",
    sending: true,
    receiving: false,
    dns_provider: null,
    open_tracking: false,
    click_tracking: false,
    tls: "opportunistic",
    tracking_subdomain: null,
    return_path: "send",
    ip_pool: "shared",
    dedicated_ip_id: null,
    created_at: "2026-12-01T10:00:00.000Z",
    last_checked_at: null,
    verified_at: null,
    records: [
      {
        record: "dkim",
        type: "TXT",
        name: "isent._domainkey",
        value: "p=",
        priority: null,
        ttl: "Auto",
        status: "pending",
        required: true,
      },
    ],
  });

  it("checks the API, the clock, the key and each domain, rechecking the ones not verified", async () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const result = await cli(["doctor"], {
      env,
      now: () => now,
      api: (call: Call) => {
        if (!call.headers.authorization) return json({ name: "missing_api_key" }, 401, { date: new Date(now - 45_000).toUTCString() });
        return routes({
          "GET /domains": list([domain("ok", "verified"), domain("late", "pending")]),
          "POST /domains/late/verify": domain("late", "pending"),
        })(call);
      },
    });
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c: { name: string; status: string }) => [c.name, c.status])).toEqual([
      ["API", "ok"],
      ["Clock", "warn"],
      ["API key", "ok"],
      ["ok.acme.com", "ok"],
      ["late.acme.com", "warn"],
    ]);
    expect(report.checks[1].detail).toBe("45 s ahead of the API");
    expect(report.checks[4].detail).toBe("pending: dkim (TXT isent._domainkey) not found yet");
    expect(result.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /v1/domains",
      "GET /v1/domains",
      "POST /v1/domains/late/verify",
    ]);
  });

  it("fails (exit 1) on an invalid key, a big clock skew or an unreachable API", async () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const invalid = await cli(["doctor"], {
      env,
      now: () => now,
      api: (call) =>
        json({ statusCode: 401, name: call.headers.authorization ? "invalid_api_key" : "missing_api_key", message: "No." }, 401, {
          date: new Date(now + 600_000).toUTCString(),
        }),
    });
    expect(invalid.code).toBe(1);
    const checks = JSON.parse(invalid.stdout.slice(0, invalid.stdout.lastIndexOf("}") + 1)).checks;
    expect(checks.find((c: { name: string }) => c.name === "Clock")).toMatchObject({ status: "fail", detail: "600 s behind the API" });
    expect(checks.find((c: { name: string }) => c.name === "API key")).toMatchObject({ status: "fail" });
    const down = await cli(["doctor"], {
      env,
      api: () => {
        throw new TypeError("connect ECONNREFUSED");
      },
    });
    expect(down.code).toBe(1);
    expect(JSON.parse(down.stdout).checks[0]).toMatchObject({ name: "API", status: "fail" });
    const nokey = await cli(["doctor"], { api: () => json({}, 401, { date: new Date().toUTCString() }) });
    expect(JSON.parse(nokey.stdout).checks.at(-1)).toMatchObject({ name: "API key", status: "fail", detail: "none" });
  });

  it("warns for a sending-only key and skips the domains", async () => {
    const result = await cli(["doctor"], {
      env,
      api: (call) =>
        call.headers.authorization
          ? json({ statusCode: 403, name: "restricted_api_key", message: "Only sending." }, 403)
          : json({}, 401, { date: new Date().toUTCString() }),
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).checks.map((c: { status: string }) => c.status)).toEqual(["ok", "ok", "warn"]);
  });
});

describe("mcp install", () => {
  const setup = () => {
    const home = tempDir();
    const claude = join(home, ".config", "Claude", "claude_desktop_config.json");
    const cursor = join(home, ".cursor", "mcp.json");
    const vscode = join(home, ".config", "Code", "User", "mcp.json");
    return { home, claude, cursor, vscode };
  };
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

  it("installs a workspace profile without storing a token in client config", async () => {
    const { home, cursor } = setup();
    const config = join(home, "config");
    const origin = "https://isent.dev";
    const profile = "support";
    const accessToken = "is_oat_workspace_access";
    const refreshToken = "is_ort_workspace_refresh";
    await writePrivateFile(
      join(config, `workspace-${profile}.json`),
      JSON.stringify({
        origin,
        clientId: "fixture",
        accessToken,
        refreshToken,
        expiresAt: Date.now() + 3_600_000,
      }),
    );
    const args = ["mcp", "install", "--client", "cursor", "--workspace", profile, "--read-only", "--yes"];
    const result = await cli(args, { home, env: { ISENT_API_KEY: LIVE_KEY, ISENT_APP_URL: origin } });
    expect(result.code).toBe(0);
    expect(read(cursor).mcpServers.isent).toEqual({
      command: "npx",
      args: ["-y", MCP, "--workspace", profile, "--read-only"],
      env: { ISENT_APP_URL: origin, ISENT_CONFIG_DIR: config },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ workspace: profile, written: [{ client: "cursor" }] });
    for (const secret of [accessToken, refreshToken, LIVE_KEY]) {
      expect(readFileSync(cursor, "utf8") + result.stdout + result.stderr).not.toContain(secret);
    }
    expect((await cli([...args, "--enable", "all"], { home })).code).toBe(2);
  });

  it("writes each client's config, keeps other servers, and never prints the key", async () => {
    const { home, claude, cursor, vscode } = setup();
    mkdirSync(dirname(claude), { recursive: true });
    writeFileSync(claude, JSON.stringify({ mcpServers: { other: { command: "other" } }, theme: "dark" }, null, 2));
    mkdirSync(dirname(vscode), { recursive: true });
    const result = await cli(["mcp", "install", "--yes", "--read-only"], { home, env: { ISENT_API_KEY: LIVE_KEY } });
    expect(result.code).toBe(0);
    // Cursor is not installed (no ~/.cursor), so it is left alone.
    expect(() => readFileSync(cursor)).toThrow();
    const groups = await cli(["mcp", "install", "--yes", "--client", "cursor", "--enable", "webhooks,api_keys,receiving"], {
      home,
      env: { ISENT_API_KEY: LIVE_KEY },
    });
    expect(groups.code).toBe(0);
    expect(read(cursor).mcpServers.isent.args).toEqual(["-y", MCP, "--enable", "webhooks,api_keys,receiving"]);
    expect(read(claude)).toEqual({
      mcpServers: {
        other: { command: "other" },
        isent: {
          command: "npx",
          args: ["-y", MCP, "--read-only"],
          env: { ISENT_API_KEY: LIVE_KEY, ISENT_BASE_URL: "https://api.test/v1" },
        },
      },
      theme: "dark",
    });
    expect(read(vscode)).toEqual({
      servers: {
        isent: {
          type: "stdio",
          command: "npx",
          args: ["-y", MCP, "--read-only"],
          env: { ISENT_API_KEY: LIVE_KEY, ISENT_BASE_URL: "https://api.test/v1" },
        },
      },
    });
    expect(await hasPrivateFilePermissions(vscode)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(vscode).mode & 0o777).toBe(0o600);
    }
    expect(result.stdout + result.stderr).not.toContain(LIVE_KEY);
    expect(result.stderr).toContain("is_live_0123…");
    expect(result.stderr).toContain('+     "isent": {');
    expect(JSON.parse(result.stdout)).toMatchObject({ key: "is_live_0123…", written: [{ client: "claude" }, { client: "vscode" }] });
  });

  it("asks before writing at a terminal, and refuses without --yes elsewhere", async () => {
    const { home, cursor } = setup();
    const refused = await cli(["mcp", "install", "--client", "cursor"], { home, env });
    expect(refused.code).toBe(2);
    expect(() => readFileSync(cursor)).toThrow();
    const declined = await cli(["mcp", "install", "--client", "cursor"], { home, env, tty: true, answers: ["no"] });
    expect(declined.code).toBe(1);
    expect(() => readFileSync(cursor)).toThrow();
    const accepted = await cli(["mcp", "install", "--client", "cursor"], { home, env, tty: true, answers: ["y"] });
    expect(accepted.code).toBe(0);
    expect(accepted.prompts[0]).toContain("Write this change?");
    expect(read(cursor).mcpServers.isent.env.ISENT_API_KEY).toBe(KEY);
    const again = await cli(["mcp", "install", "--client", "cursor"], { home, env });
    expect(again.code).toBe(0);
    expect(again.stderr).toContain("already set up");

    // If an already-matching MCP config has overly open permissions (0644 on POSIX, or extra BUILTIN\Users ACE on Windows),
    // mcp install refuses to report it as "already set up" and instead rewrites it with private owner-only permissions.
    if (process.platform === "win32") {
      execFileSync(windowsSystemExecutable("icacls.exe", process.env), [cursor, "/grant", "*S-1-5-32-545:(R)"], {
        windowsHide: true,
      });
    } else {
      chmodSync(cursor, 0o644);
    }
    const openPerms = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home, env });
    expect(openPerms.code).toBe(0);
    expect(openPerms.stderr).toContain("permissions need tightening");
    expect(await hasPrivateFilePermissions(cursor)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(cursor).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses a tool group isent-mcp does not know, before writing anything", async () => {
    const { home, cursor } = setup();
    const typo = await cli(["mcp", "install", "--yes", "--client", "cursor", "--enable", "webhooks,webhoks"], { home, env });
    expect(typo.code).toBe(2);
    expect(JSON.parse(typo.stderr).error).toMatchObject({ name: "usage", message: 'Unknown tool group "webhoks".' });
    const shown = await cli(["mcp", "install", "--yes", "--client", "cursor", "--enable", "webhoks"], { home, env, tty: true });
    expect(shown.stderr).toContain(
      "Groups: send, emails, receiving, domains, contacts, templates, broadcasts, webhooks, api_keys, suppressions, or all.",
    );
    expect(() => readFileSync(cursor)).toThrow();
    // isent-mcp reads names in any case, with - for _, and all.
    const ok = await cli(["mcp", "install", "--yes", "--client", "cursor", "--enable", "API-Keys all"], { home, env });
    expect(ok.code).toBe(0);
    expect(read(cursor).mcpServers.isent.args).toEqual(["-y", MCP, "--enable", "API-Keys all"]);
  });

  it("knows the same tool groups as isent-mcp", () => {
    expect([...MCP_TOOL_GROUPS]).toEqual([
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
    ]);
  });

  it("leaves a config with comments alone and shows what to add", async () => {
    const { home, vscode } = setup();
    mkdirSync(dirname(vscode), { recursive: true });
    const original = '{\n  // my servers\n  "servers": {}\n}\n';
    writeFileSync(vscode, original);
    const result = await cli(["mcp", "install", "--client", "vscode", "--yes"], { home, env });
    expect(result.code).toBe(0);
    expect(readFileSync(vscode, "utf8")).toBe(original);
    expect(result.stderr).toContain("skipped: it has comments");
    expect(result.stderr).not.toContain(KEY);
    expect(JSON.parse(result.stdout).skipped).toHaveLength(1);
  });

  it("stops on a non-ENOENT read failure instead of replacing an unreadable config and losing sibling servers", async () => {
    const { home, vscode } = setup();
    mkdirSync(dirname(vscode), { recursive: true });
    const siblingConfig = JSON.stringify({ servers: { github: { command: "npx" } } }, null, 2);
    writeFileSync(vscode, siblingConfig, { mode: 0o000 });
    try {
      // On POSIX (non-root), mode 0000 yields EACCES; also test EISDIR so Windows and root containers verify non-ENOENT failure.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const denied = await cli(["mcp", "install", "--client", "vscode", "--yes"], { home, env });
        expect(denied.code).toBe(1);
        expect(denied.stderr).toContain("Could not read");
        chmodSync(vscode, 0o600);
        expect(readFileSync(vscode, "utf8")).toBe(siblingConfig);
      }
    } finally {
      try {
        chmodSync(vscode, 0o600);
      } catch {}
    }
    const { home: dirHome, cursor } = setup();
    mkdirSync(cursor, { recursive: true }); // target.path is a directory -> EISDIR (non-ENOENT)
    const eisdir = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home: dirHome, env });
    expect(eisdir.code).toBe(1);
    expect(eisdir.stderr).toContain("Could not read");
    expect(statSync(cursor).isDirectory()).toBe(true);

    // Skips existing files whose mcpServers / servers key is null, an array, or a scalar instead of overwriting them.
    for (const malformedContainer of [
      '{"mcpServers":null}\n',
      '{"mcpServers":["existing-item"]}\n',
      '{"mcpServers":"scalar-secret-value"}\n',
      '{"mcpServers":42}\n',
    ]) {
      const { home: badContainerHome, cursor: badCursor } = setup();
      mkdirSync(dirname(badCursor), { recursive: true });
      writeFileSync(badCursor, malformedContainer);
      const skipped = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home: badContainerHome, env });
      expect(skipped.code).toBe(0);
      expect(JSON.parse(skipped.stdout).written).toEqual([]);
      expect(JSON.parse(skipped.stdout).skipped[0]?.reason).toBe('"mcpServers" is not a JSON object');
      expect(readFileSync(badCursor, "utf8")).toBe(malformedContainer);
      expect(skipped.stderr).not.toContain("scalar-secret-value");
      expect(skipped.stderr).not.toContain("existing-item");
    }
  });

  it("uses a shell-free node launcher on Windows, rejects --allowed-file-dirs on Windows, and uses macOS paths on macOS", async () => {
    const home = tempDir();
    const win = await cli(["mcp", "install", "--client", "claude", "--yes"], {
      home,
      env: { ...env, APPDATA: join(home, "AppData") },
      platform: "win32",
    });
    expect(win.code).toBe(0);
    const winEntry = read(join(home, "AppData", "Claude", "claude_desktop_config.json")).mcpServers.isent;
    expect(winEntry).toMatchObject({
      command: "node",
      args: ["-e", WINDOWS_NPX_BOOTSTRAP, "--", "-y", MCP],
    });
    expect(winEntry.args).not.toContain("/c");

    // Windows rejects --allowed-file-dirs (including empty string) before writing any config (local file attachments are POSIX-only in isent-mcp).
    for (const dirFlagValue of ["C:\\Users\\Alice\\R&D", ""]) {
      const winDirsHome = tempDir();
      const winDirs = await cli(["mcp", "install", "--client", "claude", "--allowed-file-dirs", dirFlagValue, "--yes"], {
        home: winDirsHome,
        env: { ...env, APPDATA: join(winDirsHome, "AppData") },
        platform: "win32",
      });
      expect(winDirs.code).toBe(2);
      expect(JSON.parse(winDirs.stderr).error.name).toBe("usage");
      expect(() => readFileSync(join(winDirsHome, "AppData", "Claude", "claude_desktop_config.json"))).toThrow();
    }

    // Verify WINDOWS_NPX_BOOTSTRAP passes shell metacharacters strictly as argv data without invoking cmd.exe.
    const fakeNodeRoot = tempDir();
    const fakeNpxDir = join(fakeNodeRoot, "npm", "node_modules", "npm", "bin");
    mkdirSync(fakeNpxDir, { recursive: true });
    writeFileSync(join(fakeNpxDir, "npx-cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    const dangerousArg = "C:\\Users\\Alice\\R&D|echo_pwned&%ISENT_API_KEY%";
    const directBootstrap = WINDOWS_NPX_BOOTSTRAP.replace(
      "const cli=[bundled,app].find((p)=>p&&existsSync(p));",
      `const cli=${JSON.stringify(join(fakeNpxDir, "npx-cli.js"))};`,
    );
    const probe = spawnSync(process.execPath, ["-e", directBootstrap, "--", "-y", MCP, dangerousArg], {
      encoding: "utf8",
      env: { ...process.env, ISENT_API_KEY: LIVE_KEY },
    });
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual(["-y", MCP, dangerousArg]);
    if (process.platform === "win32") {
      const realWinNpx = spawnSync("node", ["-e", WINDOWS_NPX_BOOTSTRAP, "--", "--version"], { encoding: "utf8" });
      expect(realWinNpx.status).toBe(0);
      expect(realWinNpx.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    }

    const mac = await cli(["mcp", "install", "--client", "all", "--yes"], { home, env, platform: "darwin" });
    expect(JSON.parse(mac.stdout).written.map((w: { path: string }) => w.path.replace(home, "~").replaceAll("\\", "/"))).toEqual([
      "~/Library/Application Support/Claude/claude_desktop_config.json",
      "~/.cursor/mcp.json",
      "~/Library/Application Support/Code/User/mcp.json",
    ]);
  });

  it("pins isent-mcp to this CLI's version, and always pins ISENT_BASE_URL to the profile's API", async () => {
    const { home, cursor } = setup();
    const result = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home, env: { ...env, ISENT_BASE_URL: undefined } });
    expect(result.code).toBe(0);
    const entry = read(cursor).mcpServers.isent;
    expect(entry).toEqual({
      command: "npx",
      args: ["-y", `isent-mcp@${MCP_VERSION}`],
      env: { ISENT_API_KEY: KEY, ISENT_BASE_URL: "https://api.isent.dev/v1" },
    });
    expect(MCP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    // An entry an older CLI wrote (unpinned or missing ISENT_BASE_URL) is updated to the pinned one.
    writeFileSync(
      cursor,
      JSON.stringify({ mcpServers: { isent: { command: "npx", args: ["-y", "isent-mcp"], env: { ISENT_API_KEY: KEY } } } }),
    );
    const again = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home, env: { ...env, ISENT_BASE_URL: undefined } });
    expect(JSON.parse(again.stdout).written).toEqual([{ client: "cursor", path: cursor }]);
    expect(read(cursor).mcpServers.isent.args).toEqual(["-y", MCP]);
    expect(read(cursor).mcpServers.isent.env.ISENT_BASE_URL).toBe("https://api.isent.dev/v1");
  });

  it("never prints other MCP servers' credentials or non-isent env values in the diff preview", async () => {
    const { home, cursor } = setup();
    mkdirSync(dirname(cursor), { recursive: true });
    // Compact single-line JSON with another server's secret and an unexpected env key on isent.
    writeFileSync(
      cursor,
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "ghp_otherServerSecret999" } },
          isent: {
            type: "custom_secret_type_10",
            command: "custom_secret_command_11",
            args: [
              "-y",
              "isent-mcp@secret_pkg_token_9",
              "isent-mcp@01.2.3",
              "isent-mcp@1.0.0-01",
              "--api-key",
              "arg_secret_1",
              "--token=arg_secret_2",
              "--secret_flag_name_12",
              "split_secret_3",
              "--secret_eq_flag_name_13=eq_val",
              "--enable",
              "unknown_secret_group_5",
              "--enable=unknown_secret_group_6",
              "-e",
              "arbitrary_inline_script_secret_21",
              "positional_secret_4",
              "https://u:p@mcp.test/sse?key_only_query_secret_14&token=q_secret&enable=unknown_secret_group_8&read_only=1",
            ],
            url: "https://user_secret:pass_secret@isent.dev/secret_path_token_19/mcp?url_key_only_secret_15&api_key=url_secret&read_only=1#frag_secret",
            headers: { Authorization: "Bearer header_secret_99", "X-Secret-Header-Name-16": "1" },
            customTokenField_17: "unexpected_field_secret",
            env: {
              ISENT_API_KEY: "custom_non_prefixed_secret",
              ISENT_BASE_URL:
                "https://base_user:base_pass@api.test/tenant_secret_20/v1?secret_param_name=base_query_secret#base_frag_secret",
              ISENT_MCP_ENABLE: "unknown_secret_group_7",
              EXTRA_SECRET_KEY_18: "hunter2",
            },
          },
        },
      }),
    );
    const result = await cli(["mcp", "install", "--client", "cursor", "--yes"], { home, env });
    expect(result.code).toBe(0);
    for (const secret of [
      "ghp_otherServerSecret999",
      "isent-mcp@01.2.3",
      "isent-mcp@1.0.0-01",
      "custom_non_prefixed_secret",
      "hunter2",
      "arg_secret_1",
      "arg_secret_2",
      "split_secret_3",
      "positional_secret_4",
      "unknown_secret_group_5",
      "unknown_secret_group_6",
      "unknown_secret_group_7",
      "unknown_secret_group_8",
      "secret_pkg_token_9",
      "custom_secret_type_10",
      "custom_secret_command_11",
      "secret_flag_name_12",
      "secret_eq_flag_name_13",
      "key_only_query_secret_14",
      "url_key_only_secret_15",
      "X-Secret-Header-Name-16",
      "customTokenField_17",
      "EXTRA_SECRET_KEY_18",
      "base_user",
      "base_pass",
      "secret_param_name",
      "base_query_secret",
      "base_frag_secret",
      "q_secret",
      "user_secret",
      "pass_secret",
      "arbitrary_inline_script_secret_21",
      "url_secret",
      "frag_secret",
      "header_secret_99",
      "unexpected_field_secret",
      "secret_path_token_19",
      "tenant_secret_20",
    ]) {
      expect(result.stderr).not.toContain(secret);
    }
    expect(result.stderr).toContain("<redacted>");
    expect(read(cursor).mcpServers.github.env.GITHUB_TOKEN).toBe("ghp_otherServerSecret999");
  });

  it("needs a key and a known client, and never echoes invalid ISENT_BASE_URL values", async () => {
    expect((await cli(["mcp", "install", "--client", "all", "--yes"])).code).toBe(3);
    expect((await cli(["mcp", "install", "--client", "emacs"], { env })).code).toBe(2);
    expect((await cli(["mcp", "install"], { env })).code).toBe(2);
    for (const badBase of [
      "http://mcp_u:mcp_p@evil.test/v1?token=mcp_q#mcp_f",
      "https://mcp_u:mcp_p@api.test/v1?token=mcp_q#mcp_f",
      "invalid-url-mcp_raw_secret",
    ]) {
      const bad = await cli(["mcp", "install", "--client", "cursor", "--yes"], {
        env: { ...env, ISENT_BASE_URL: badBase },
      });
      expect(bad.code).toBe(2);
      for (const secret of ["mcp_u", "mcp_p", "mcp_q", "mcp_f", "mcp_raw_secret"]) {
        expect(bad.stderr).not.toContain(secret);
        expect(bad.stdout).not.toContain(secret);
      }
    }
  });
});

describe("diff", () => {
  it("marks added and removed lines with context", () => {
    const lines = diffLines("a\nb\nc\nd\ne\nf\ng\nh\n", "a\nb\nc\nd\nX\nf\ng\nh\n");
    expect(formatDiff(lines, 1)).toEqual(["  …", "  d", "- e", "+ X", "  f", "  …"]);
    expect(formatDiff(diffLines("", "{\n}\n"))).toEqual(["+ {", "+ }"]);
  });
});

describe("webhooks listen (in memory)", () => {
  const delivery = (id: string, eventType = "email.delivered") => ({
    object: "webhook_delivery",
    id,
    webhook_id: "wh_1",
    event_id: `evt_${id}`,
    event_type: eventType,
    status: "succeeded",
    attempt: 1,
    response_status: 200,
    response_body: null,
    duration_ms: 10,
    next_attempt_at: null,
    last_attempt_at: null,
    created_at: "2026-12-03T10:00:00.000Z",
    payload: { type: eventType, created_at: "2026-12-03T10:00:00.000Z", data: { email_id: "em_1", id } },
  });

  const endpoint = (status = "enabled") => ({
    object: "webhook",
    id: "wh_1",
    url: "https://acme.com/hooks",
    description: null,
    events: ["email.delivered"],
    status,
    failing_since: null,
    created_at: "2026-12-01T10:00:00.000Z",
  });

  it("forwards only new deliveries, oldest first, signed with the local secret", async () => {
    const secret = "whsec_dGVzdHNlY3JldHRlc3RzZWNyZXQ=";
    const pages = [list([delivery("d_1")]), list([delivery("d_3", "email.bounced"), delivery("d_2"), delivery("d_1")])];
    let poll = 0;
    const forwarded: Call[] = [];
    const result = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks", "--secret", secret], {
      env,
      api: (call) => {
        if (call.url.host === "localhost:4242") {
          forwarded.push(call);
          return new Response("ok", { status: 202 });
        }
        if (call.url.pathname === "/v1/webhooks") return json(list([{ id: "wh_1", url: "https://acme.com/hooks" }]));
        return json(pages[Math.min(poll++, pages.length - 1)]);
      },
      onSleep: (count) => count === 3,
    });
    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ event: "ready", webhookId: "wh_1", forwardTo: "http://localhost:4242" });
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);

    const ttyResult = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks", "--secret", secret], {
      env: { ...env, NO_COLOR: "1" },
      tty: true,
      api: (call) => {
        if (call.url.pathname === "/v1/webhooks") return json(list([{ id: "wh_1", url: "https://acme.com/hooks" }]));
        return json(list([]));
      },
      onSleep: () => true,
    });
    expect(ttyResult.stdout).toContain("Using the signing secret passed via --secret.");
    expect(ttyResult.stdout).not.toContain(secret);
    expect(ttyResult.stderr).not.toContain(secret);

    for (const emptySecret of ["", "   "]) {
      const emptyRes = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks", "--secret", emptySecret], { env });
      expect(emptyRes.code).toBe(2);
      expect(emptyRes.stdout).toBe("");
      expect(emptyRes.stderr).toContain("--secret must be a whsec_ secret");
    }
    for (const bareAtUrl of ["http://@localhost:4242/hooks", "  https://@acme.test/hooks  ", "http://:@localhost:4242/hooks"]) {
      const atRes = await cli(["webhooks", "listen", "--forward-to", bareAtUrl], { env });
      expect(atRes.code).toBe(2);
      expect(atRes.stderr).toContain("--forward-to must not include URL credentials");
    }
    for (const nonCanonicalUrl of [
      "http:///@localhost:4242/hooks",
      "http:/@localhost:4242/hooks",
      "http:\\\\@localhost:4242/hooks",
      "http:///localhost:4242/hooks",
      "http://\t@localhost:4242/hooks",
      "ht\ttp://@localhost:4242/hooks",
      "\thttp://localhost:4242/hooks",
      "http://localhost:4242/hooks\n",
      "http://localhost:4242/hooks\t",
      "http://localhost:4242/hooks?",
      "http://localhost:4242/hooks#",
      "http://localhost:4242/hooks?foo=1#",
      "http://localhost:4242/hooks#frag",
    ]) {
      const badRes = await cli(["webhooks", "listen", "--forward-to", nonCanonicalUrl], { env });
      expect(badRes.code).toBe(2);
      expect(badRes.calls).toHaveLength(0);
    }
    expect(lines.slice(1).map((l) => [l.eventId, l.status])).toEqual([
      ["evt_d_2", 202],
      ["evt_d_3", 202],
    ]);
    expect(forwarded).toHaveLength(2);
    for (const call of forwarded) {
      const payload = JSON.stringify(call.body);
      const event = await verifyWebhook({ payload, headers: call.headers, secret });
      expect(event).toMatchObject({ type: expect.stringMatching(/^email\./) });
    }
    expect(forwarded[0]!.headers["webhook-id"]).toBe("evt_d_2");
  });

  /**
   * A deliveries list as the API serves it: newest first, `limit` per page, `after` a cursor. `arrive(n)` adds n
   * deliveries, each one second newer than the last.
   */
  function deliveryLog() {
    const all: ReturnType<typeof delivery>[] = [];
    let clock = Date.parse("2026-12-03T10:00:00.000Z");
    const arrive = (n: number) => {
      for (let i = 0; i < n; i++) {
        const id = `d_${String(all.length + 1).padStart(4, "0")}`;
        clock += 1000;
        all.push({ ...delivery(id), created_at: new Date(clock).toISOString() });
      }
    };
    const page = (url: URL) => newestFirst(all, url);
    return { all, arrive, page };
  }

  async function listenTo(
    log: ReturnType<typeof deliveryLog>,
    options: { polls: number; onPoll?: (n: number) => void; onForward?: (n: number) => void },
  ) {
    const forwarded: string[] = [];
    const result = await cli(["webhooks", "listen", "--webhook", "wh_1", "--forward-to", "http://localhost:4242/hooks"], {
      env,
      api: (call) => {
        if (call.url.host === "localhost:4242") {
          forwarded.push(call.headers["webhook-id"] as string);
          options.onForward?.(forwarded.length);
          return new Response("ok", { status: 200 });
        }
        if (call.url.pathname === "/v1/webhooks/wh_1") return json(endpoint());
        return json(log.page(call.url));
      },
      onSleep: (count) => {
        options.onPoll?.(count);
        return count > options.polls;
      },
    });
    expect(result.code).toBe(0);
    return { forwarded, result };
  }

  it("forwards every delivery of a burst larger than many pages, oldest first, once each", async () => {
    const log = deliveryLog();
    log.arrive(30); // the baseline: never forwarded
    const { forwarded, result } = await listenTo(log, {
      polls: 3,
      onPoll: (n) => {
        if (n === 1) log.arrive(640);
        if (n === 2) log.arrive(7);
      },
    });
    const expected = log.all.slice(30).map((d) => d.event_id);
    expect(forwarded).toHaveLength(647);
    expect(forwarded).toEqual(expected);
    expect(new Set(forwarded).size).toBe(forwarded.length);
    // The 640 were read in one poll, across pages, before any was forwarded.
    const pages = result.calls.filter((c) => c.url.pathname.endsWith("/deliveries"));
    expect(pages.length).toBeGreaterThan(7);
  });

  it("keeps up behind a slow target: what arrives while forwarding goes out on the next poll, none skipped or doubled", async () => {
    const log = deliveryLog();
    log.arrive(5);
    const { forwarded } = await listenTo(log, {
      polls: 4,
      onPoll: (n) => {
        if (n === 1) log.arrive(300);
      },
      // Each forward is slow enough for three more deliveries to arrive, for the first 200 of them.
      onForward: (n) => {
        if (n <= 200) log.arrive(3);
      },
    });
    const expected = log.all.slice(5).map((d) => d.event_id);
    expect(expected).toHaveLength(900);
    expect(forwarded).toEqual(expected);
    expect(new Set(forwarded).size).toBe(900);
  });

  it("drops a range that failed mid-way and reads it whole on the next poll", async () => {
    const log = deliveryLog();
    // The SDK retries a GET twice itself: three failures in a row reach the CLI.
    let failures = 0;
    const forwarded: string[] = [];
    const result = await cli(["webhooks", "listen", "--webhook", "wh_1", "--forward-to", "http://localhost:4242/hooks"], {
      env,
      api: (call) => {
        if (call.url.host === "localhost:4242") {
          forwarded.push(call.headers["webhook-id"] as string);
          return new Response("ok", { status: 200 });
        }
        if (call.url.pathname === "/v1/webhooks/wh_1") return json(endpoint());
        if (failures > 0 && call.url.searchParams.get("after")) {
          failures--;
          return apiError(429, "rate_limit_exceeded", "Slow down.");
        }
        return json(log.page(call.url));
      },
      onSleep: (count) => {
        if (count === 1) {
          log.arrive(250);
          failures = 3;
        }
        return count > 3;
      },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Retrying");
    expect(forwarded).toEqual(log.all.map((d) => d.event_id));
  });

  it("asks which endpoint when there are several, and needs --webhook when it cannot ask, redacting endpoint URL paths and queries", async () => {
    const api = routes({
      "GET /webhooks": list([
        { id: "wh_1", url: "https://hooks.acme.test/secret_path_1?tok=secret_q_1" },
        { id: "wh_2", url: "https://hooks2.acme.test/secret_path_2?tok=secret_q_2" },
      ]),
      "GET /webhooks/wh_2/deliveries": list([]),
    });
    const blind = await cli(["webhooks", "listen", "--forward-to", "http://localhost:1/private_hook_path"], { env, api });
    expect(blind.code).toBe(2);
    expect(blind.stdout + blind.stderr).not.toContain("secret_path_1");
    expect(blind.stdout + blind.stderr).not.toContain("secret_q_1");
    const pipedStdin = testContext({ env, api, tty: true });
    pipedStdin.ctx.stdin.isTTY = false;
    expect(await run(["webhooks", "listen", "--forward-to", "http://localhost:1/private_hook_path"], pipedStdin.ctx)).toBe(2);
    expect(pipedStdin.out().stderr).toContain("https://hooks.acme.test");
    expect(pipedStdin.out().stderr).not.toContain("secret_path_1");
    expect(pipedStdin.out().stderr).not.toContain("secret_q_1");
    const chosen = await cli(["webhooks", "listen", "--forward-to", "http://localhost:1/private_hook_path"], {
      env,
      api,
      tty: true,
      answers: ["2"],
      onSleep: () => true,
    });
    expect(chosen.code).toBe(0);
    expect(chosen.stdout + chosen.stderr).toContain("https://hooks2.acme.test");
    expect(chosen.stdout + chosen.stderr).not.toContain("secret_path_2");
    expect(chosen.stdout + chosen.stderr).not.toContain("secret_q_2");
    expect(chosen.stdout + chosen.stderr).not.toContain("private_hook_path");
    expect(chosen.calls.at(-1)!.url.pathname).toBe("/v1/webhooks/wh_2/deliveries");
  });

  it("refuses a bad target or secret, rejects URL userinfo on --forward-to, and redacts forwarding transport errors", async () => {
    expect((await cli(["webhooks", "listen"], { env })).code).toBe(2);
    expect((await cli(["webhooks", "listen", "--forward-to", "ftp://x"], { env })).code).toBe(2);
    expect((await cli(["webhooks", "listen", "--forward-to", "http://localhost/x", "--secret", "nope"], { env })).code).toBe(2);
    const userinfoTarget = await cli(
      ["webhooks", "listen", "--forward-to", "http://fwd_user_sec:fwd_pass_sec@localhost:4242/hooks?tok=fwd_q_sec"],
      { env },
    );
    expect(userinfoTarget.code).toBe(2);
    expect(userinfoTarget.stderr).not.toContain("fwd_user_sec");
    expect(userinfoTarget.stderr).not.toContain("fwd_pass_sec");
    expect(userinfoTarget.stderr).not.toContain("fwd_q_sec");

    const pages = [list([]), list([delivery("d_fail")])];
    let poll = 0;
    const failForward = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks?token=fwd_query_secret"], {
      env,
      api: (call) => {
        if (call.url.host === "localhost:4242") {
          throw new TypeError("fetch failed: http://localhost:4242/hooks?token=fwd_query_secret ECONNREFUSED");
        }
        if (call.url.pathname === "/v1/webhooks") return json(list([endpoint()]));
        return json(pages[Math.min(poll++, pages.length - 1)]);
      },
      onSleep: (count) => count === 2,
    });
    expect(failForward.code).toBe(0);
    expect(failForward.stdout + failForward.stderr).not.toContain("fwd_query_secret");
    const events = failForward.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.at(-1)).toMatchObject({ event: "forwarded", status: null, error: "request failed" });
  });

  it("refuses a secret that is not valid base64 before listening, instead of failing at the first event", async () => {
    // Base64 characters, but a length no decoder takes (5 characters leave a 6-bit remainder).
    for (const secret of ["whsec_abcde", "whsec_a=", "whsec_abc=="]) {
      const result = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks", "--secret", secret], {
        env,
        api: (call) => (call.url.pathname === "/v1/webhooks" ? json(list([endpoint()])) : json(list([delivery("d_2"), delivery("d_1")]))),
        onSleep: (count) => count === 2,
      });
      expect(result.code, secret).toBe(2);
      expect(JSON.parse(result.stderr.trim().split("\n").at(-1)!).error.message).toContain("--secret");
      expect(result.calls).toHaveLength(0);
    }
  });

  it("warns that a disabled endpoint gets no events, whether chosen or found", async () => {
    const api = routes({
      "GET /webhooks": list([endpoint("disabled")]),
      "GET /webhooks/wh_1": endpoint("disabled"),
      "GET /webhooks/wh_1/deliveries": list([]),
    });
    for (const argv of [[], ["--webhook", "wh_1"]]) {
      const result = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks", ...argv], {
        env,
        api,
        onSleep: () => true,
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("wh_1 is disabled");
    }
    const enabled = await cli(["webhooks", "listen", "--webhook", "wh_1", "--forward-to", "http://localhost:4242/hooks"], {
      env,
      api: routes({ "GET /webhooks/wh_1": endpoint(), "GET /webhooks/wh_1/deliveries": list([]) }),
      onSleep: () => true,
    });
    expect(enabled.stderr).not.toContain("disabled");
    // An endpoint that does not exist stops it at once.
    const missing = await cli(["webhooks", "listen", "--webhook", "wh_9", "--forward-to", "http://localhost:4242/hooks"], { env, api });
    expect(missing.code).toBe(1);
  });

  it("does not follow a redirect from --forward-to: the 3xx is the answer", async () => {
    const pages = [list([]), list([delivery("d_1")])];
    let poll = 0;
    const result = await cli(["webhooks", "listen", "--forward-to", "http://localhost:4242/hooks"], {
      env,
      api: (call) => {
        if (call.url.host === "localhost:4242")
          return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } });
        if (call.url.pathname === "/v1/webhooks") return json(list([endpoint()]));
        return json(pages[Math.min(poll++, pages.length - 1)]);
      },
      onSleep: (count) => count === 2,
    });
    expect(result.code).toBe(0);
    const forwarded = result.calls.filter((c) => c.url.host === "localhost:4242");
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.redirect).toBe("manual");
    expect(result.calls.some((c) => c.url.host === "elsewhere.test")).toBe(false);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({ event: "forwarded", eventId: "evt_d_1", status: 302 });
  });
});
