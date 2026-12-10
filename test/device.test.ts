import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Call, cli, fakeBin, json, LIVE_KEY, tempDir } from "./helpers";

const authorization = {
  device_code: "dev_123",
  user_code: "WDJB-MJHT",
  verification_uri: "https://app.test/cli/authorize",
  verification_uri_complete: "https://app.test/cli/authorize?code=WDJB-MJHT",
  expires_in: 600,
  interval: 5,
};

const EXPIRES_AT = "2027-03-05T10:00:00.000Z";

/** The app's two endpoints; the token endpoint answers from `answers`, then 200. */
function app(
  answers: number[],
  token: object = { api_key: LIVE_KEY, key_id: "key_9", team_name: "Acme", permission: "sending_access", expires_at: EXPIRES_AT },
  start: object = authorization,
) {
  return (call: Call) => {
    if (call.url.href === "https://app.test/api/cli/device") return json(start);
    if (call.url.href === "https://app.test/api/cli/token") {
      const status = answers.shift();
      if (status === undefined) return json(token);
      const error = { 428: "authorization_pending", 429: "slow_down", 410: "expired_token", 403: "access_denied" }[status];
      return json({ error }, status);
    }
    return json({ error: "unexpected" }, 500);
  };
}

describe("login --web (device flow)", () => {
  it("shows the code, opens the browser, polls until approved, and stores the new key", async () => {
    const home = tempDir();
    const result = await cli(["login", "--web"], {
      home,
      api: app([428, 428, 429, 428]),
      exec: () => ({ code: 0, stdout: "", stderr: "" }),
      platform: "darwin",
    });
    expect(result.code).toBe(0);
    const device = result.calls[0]!;
    expect(device.method).toBe("POST");
    expect(device.body).toEqual({ client: "isent-cli", version: expect.any(String), hostname: "test-host" });
    expect(device.headers.authorization).toBeUndefined();
    const polls = result.calls.filter((c) => c.url.pathname === "/api/cli/token");
    expect(polls).toHaveLength(5);
    for (const poll of polls) expect(poll.body).toEqual({ device_code: "dev_123" });
    // slow_down adds 5 seconds to every later wait (RFC 8628 3.5).
    expect(result.sleeps).toEqual([5000, 5000, 5000, 10000, 10000]);
    expect(result.execs).toEqual([{ command: "/usr/bin/open", args: ["https://app.test/cli/authorize?code=WDJB-MJHT"], input: undefined }]);
    expect(result.stderr).toContain("WDJB-MJHT");
    expect(JSON.parse(result.stdout)).toMatchObject({
      profile: "default",
      teamName: "Acme",
      keyId: "key_9",
      permission: "sending_access",
      expiresAt: EXPIRES_AT,
      mode: "live",
      apiOrigin: "https://api.test",
      appOrigin: "https://app.test",
    });
    const config = JSON.parse(readFileSync(join(home, "config", "config.json"), "utf8"));
    expect(config.profiles.default).toMatchObject({ permission: "sending_access", expiresAt: EXPIRES_AT });
    const stored = JSON.parse(readFileSync(join(home, "config", "credentials"), "utf8"));
    expect(stored.profiles[config.profiles.default.credentialAccount]).toBe(LIVE_KEY);
    // Only the app was called: no API request with the new key during login.
    expect(result.calls.every((c) => c.url.host === "app.test")).toBe(true);
  });

  it("stores the access chosen in the browser and the expiry, and shows both", async () => {
    const home = tempDir();
    const full = await cli(["login", "--web", "--no-browser"], {
      home,
      tty: true,
      env: { NO_COLOR: "1" },
      api: app([], {
        api_key: LIVE_KEY,
        key_id: "key_9",
        team_name: "Acme",
        permission: "full_access",
        expires_at: "2027-03-05T10:00:00Z",
      }),
    });
    expect(full.code).toBe(0);
    expect(full.stdout).toMatch(/Permission\s+full_access\n/);
    expect(full.stdout).toMatch(/Expires\s+2027-03-05 10:00 UTC\n/);
    const sending = await cli(["login", "--web", "--no-browser"], { home, tty: true, env: { NO_COLOR: "1" }, api: app([]) });
    expect(sending.stdout).toMatch(/Permission\s+sending_access \(can only send\)\n/);
    const config = JSON.parse(readFileSync(join(home, "config", "config.json"), "utf8"));
    expect(config.profiles.default).toMatchObject({ permission: "sending_access", expiresAt: EXPIRES_AT });
  });

  it("never claims full_access when the app does not say what the key may do", async () => {
    const result = await cli(["login", "--web", "--no-browser"], { api: app([], { api_key: LIVE_KEY, key_id: "k", team_name: "T" }) });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ permission: null, expiresAt: null });
    const odd = await cli(["login", "--web", "--no-browser"], {
      api: app([], { api_key: LIVE_KEY, key_id: "k", team_name: "T", permission: "root", expires_at: "soon" }),
    });
    expect(JSON.parse(odd.stdout)).toMatchObject({ permission: null, expiresAt: null });
  });

  it("says why the app refused the key", async () => {
    const result = await cli(["login", "--web", "--no-browser"], {
      api: (call) =>
        call.url.pathname === "/api/cli/device"
          ? json(authorization)
          : json({ error: "access_denied", error_description: "This team has 50 active API keys, the most it can have." }, 403),
    });
    expect(result.code).toBe(3);
    const error = JSON.parse(result.stderr.trim().split("\n").at(-1)!).error;
    expect(error).toMatchObject({
      name: "access_denied",
      message: "The login was refused: This team has 50 active API keys, the most it can have.",
    });
  });

  it("does not follow a redirect from the app", async () => {
    for (const path of ["/api/cli/device", "/api/cli/token"]) {
      const result = await cli(["login", "--web", "--no-browser"], {
        api: (call) =>
          call.url.pathname === path
            ? new Response(null, { status: 307, headers: { location: "https://evil.test/collect" } })
            : app([])(call),
      });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stderr.trim().split("\n").at(-1)!).error).toMatchObject({ name: "unexpected_redirect", statusCode: 307 });
      for (const call of result.calls) {
        expect(call.redirect).toBe("manual");
        expect(call.url.host).toBe("app.test");
      }
    }
  });

  it("gives every request a deadline, and no poll outlives the code", async () => {
    // The token endpoint never answers: each poll is cut off when the code's time is up, not left hanging.
    const started = Date.now();
    let skipped = 0;
    const result = await cli(["login", "--web", "--no-browser"], {
      api: (call) => {
        if (call.url.pathname === "/api/cli/device") return json({ ...authorization, expires_in: 2, interval: 1 });
        return new Promise<Response>((_, reject) => {
          call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      },
      now: () => Date.now() + skipped,
      onSleep: (_, ms) => {
        skipped += ms;
        return false;
      },
    });
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stderr.trim().split("\n").at(-1)!).error.name).toBe("expired_token");
    expect(result.calls.filter((c) => c.url.pathname === "/api/cli/token")).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("saves a key only for the API of the app that issues it", async () => {
    const official = (call: Call) =>
      call.url.origin === "https://isent.dev"
        ? app([], undefined, {
            ...authorization,
            verification_uri: "https://isent.dev/cli/authorize",
            verification_uri_complete: undefined,
          })({
            ...call,
            url: new URL(call.url.pathname, "https://app.test"),
          })
        : json({ error: "unexpected" }, 500);
    // isent.dev's keys are for api.isent.dev only.
    const ok = await cli(["login", "--web", "--no-browser"], {
      env: { ISENT_APP_URL: undefined, ISENT_BASE_URL: undefined },
      api: official,
    });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ apiOrigin: "https://api.isent.dev", appOrigin: "https://isent.dev" });
    const refused = [
      // isent.dev's key, saved for another API.
      { ISENT_APP_URL: undefined, ISENT_BASE_URL: "https://api.test/v1" },
      { ISENT_APP_URL: "https://isent.dev/", ISENT_BASE_URL: "http://localhost:4010" },
      // Another app's key, saved for api.isent.dev (by default or by name).
      { ISENT_APP_URL: "https://app.test", ISENT_BASE_URL: undefined },
      { ISENT_APP_URL: "https://app.test", ISENT_BASE_URL: "https://api.isent.dev/v1" },
    ];
    for (const env of refused) {
      const result = await cli(["login", "--web", "--no-browser"], { env, api: official });
      expect(result.code, JSON.stringify(env)).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
  });

  it("opens xdg-open on Linux and rundll32 on Windows, and nothing with --no-browser", async () => {
    const ok = () => ({ code: 0, stdout: "", stderr: "" });
    const bin = fakeBin("xdg-open");
    const linux = await cli(["login", "--web"], { api: app([]), exec: ok, platform: "linux", env: { PATH: bin } });
    expect(linux.execs[0]!.command).toBe(join(bin, "xdg-open"));
    expect(
      (await cli(["login", "--web"], { api: app([]), exec: ok, platform: "win32", env: { ISENT_CREDENTIAL_STORE: "file" } })).execs[0],
    ).toMatchObject({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", authorization.verification_uri_complete],
    });
    const quiet = await cli(["login", "--web", "--no-browser"], { api: app([]), exec: ok });
    expect(quiet.execs).toHaveLength(0);
    expect(quiet.stderr).toContain("https://app.test/cli/authorize");
  });

  it("never opens a link to another origin, or over plain http", async () => {
    const ok = () => ({ code: 0, stdout: "", stderr: "" });
    const evil = { ...authorization, verification_uri: "https://evil.test/cli", verification_uri_complete: "https://evil.test/cli?code=1" };
    const result = await cli(["login", "--web"], { api: app([], undefined, evil), exec: ok, platform: "darwin" });
    expect(result.execs[0]!.args).toEqual(["https://app.test/cli/authorize"]);
    expect(result.stderr).not.toContain("evil.test");
  });

  it("exits 3 when the login is denied or the code expires", async () => {
    const denied = await cli(["login", "--web", "--no-browser"], { api: app([428, 403]) });
    expect(denied.code).toBe(3);
    expect(JSON.parse(denied.stderr.trim().split("\n").at(-1)!).error.name).toBe("access_denied");
    const expired = await cli(["login", "--web", "--no-browser"], { api: app([410]) });
    expect(expired.code).toBe(3);
    expect(JSON.parse(expired.stderr.trim().split("\n").at(-1)!).error.name).toBe("expired_token");
  });

  it("stops at expires_in even if the app keeps answering pending", async () => {
    let now = 0;
    const result = await cli(["login", "--web", "--no-browser"], {
      api: app(Array(1000).fill(428), undefined, { ...authorization, expires_in: 30 }),
      now: () => now,
      onSleep: (_, ms) => {
        now += ms;
        return false;
      },
    });
    expect(result.code).toBe(3);
    expect(result.calls.filter((c) => c.url.pathname === "/api/cli/token").length).toBeLessThanOrEqual(6);
  });

  it("stops on Ctrl-C with 130", async () => {
    const result = await cli(["login", "--web", "--no-browser"], { api: app(Array(10).fill(428)), onSleep: (count) => count === 2 });
    expect(result.code).toBe(130);
  });

  it("uses ISENT_APP_URL", async () => {
    const result = await cli(["login", "--web", "--no-browser"], {
      env: { ISENT_APP_URL: "http://localhost:3000" },
      api: (call) =>
        call.url.pathname === "/api/cli/device"
          ? json({ ...authorization, verification_uri: "http://localhost:3000/cli/authorize", verification_uri_complete: undefined })
          : json({ api_key: LIVE_KEY, key_id: "k", team_name: "T" }),
    });
    expect(result.code).toBe(0);
    expect(result.calls[0]!.url.href).toBe("http://localhost:3000/api/cli/device");
    // The pair is recorded: the key is sent only to ISENT_BASE_URL's origin from now on.
    expect(JSON.parse(result.stdout)).toMatchObject({ appOrigin: "http://localhost:3000", apiOrigin: "https://api.test" });
    expect(result.stderr).toContain("http://localhost:3000/cli/authorize");
  });
});
