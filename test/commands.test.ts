import { describe, expect, it } from "vitest";
import { apiError, cli, email, json, KEY, list, newestFirst, routes } from "./helpers";

const env = { ISENT_API_KEY: KEY };

const domain = (id: string, status: string, records: object[] = []) => ({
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
  verified_at: status === "verified" ? "2026-12-01T11:00:00.000Z" : null,
  records,
});

const record = (kind: string, status: string) => ({
  record: kind,
  type: "TXT",
  name: `${kind}.acme.com`,
  value: "v=1",
  priority: null,
  ttl: "Auto",
  status,
  required: true,
});

describe("events send", () => {
  const args = ["events", "send", "order.paid", "--contact-id", "con_1"];
  it("reports partial acceptance and preserves payload keys and the caller's idempotency key", async () => {
    const runs = [{ object: "automation_run", id: "run_1", automation_id: "au_1", status: "running" }];
    const api = () => json({ object: "event", event: "order.paid", contact_id: "con_1", runs, limit_reached: true }, 202);
    const result = await cli([...args, "--payload", '{"order_id":42}', "--idempotency-key", "order-42"], { env, api });
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]!.body).toEqual({ event: "order.paid", contact_id: "con_1", payload: { order_id: 42 } });
    expect(result.calls[0]!.headers["idempotency-key"]).toBe("order-42");
    expect(JSON.parse(result.stdout)).toMatchObject({ limitReached: true, runs: [{ automationId: "au_1" }] });
    const tty = await cli(["events", "send", "order.paid", "--email", "a@example.com"], { env, api, tty: true });
    expect(tty.stdout).toContain("run_1");
    expect(tty.stderr).toContain("monthly allowance");
  });

  it("surfaces a fully blocked event as an error", async () => {
    const api = () => json({ statusCode: 429, name: "monthly_quota_exceeded", message: "No runs left" }, 429, { "retry-after": "3600" });
    const result = await cli(args, { env, api });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error.name).toBe("monthly_quota_exceeded");
  });

  it("rejects invalid payloads and ambiguous contacts before sending", async () => {
    for (const extra of [
      ["--payload", "[]"],
      ["--payload", "{"],
      ["--email", "a@example.com"],
    ]) {
      const result = await cli([...args, ...extra], { env });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
  });
});

describe("emails", () => {
  it("lists a page with --limit and --after, and gets one with its events", async () => {
    const api = routes({
      "GET /emails": list([email("em_2")]),
      "GET /emails/em_2": {
        ...email("em_2"),
        html: "<p>x</p>",
        text: "x",
        events: [{ type: "delivered", occurred_at: "2026-12-01T10:00:02.000Z", data: {} }],
      },
    });
    const page = await cli(["emails", "list", "--limit", "5", "--after", "em_9"], { env, api });
    expect(page.calls[0]!.url.search).toBe("?limit=5&after=em_9");
    expect((await cli(["emails", "list", "--limit", "500"], { env, api })).code).toBe(2);
    const detail = await cli(["emails", "get", "em_2"], { env: { ...env, NO_COLOR: "1" }, api, tty: true });
    expect(detail.stdout).toMatch(/Status\s+delivered/);
    expect(detail.stdout).toMatch(/delivered\s+2026-12-01 10:00/);
  });

  it("cancels only with --yes when not at a terminal, and asks at one", async () => {
    const api = routes({ "POST /emails/em_1/cancel": email("em_1", "canceled") });
    const refused = await cli(["emails", "cancel", "em_1"], { env, api });
    expect(refused.code).toBe(2);
    expect(refused.calls).toHaveLength(0);
    expect((await cli(["emails", "cancel", "em_1", "--yes"], { env, api })).calls[0]!.method).toBe("POST");
    const asked = await cli(["emails", "cancel", "em_1"], { env, api, tty: true, answers: ["y"] });
    expect(asked.prompts[0]).toContain("Cancel the scheduled email em_1?");
    expect(asked.code).toBe(0);
    const declined = await cli(["emails", "cancel", "em_1"], { env, api, tty: true, answers: ["n"] });
    expect(declined.code).toBe(1);
    expect(declined.calls).toHaveLength(0);
  });
});

describe("domains, keys, templates and contacts", () => {
  it("adds a domain and shows its DNS records", async () => {
    const api = routes({ "POST /domains": domain("dom_1", "not_started", [record("dkim", "not_started")]) });
    const result = await cli(["domains", "add", "mail.acme.com", "--region", "eu-west-1"], {
      env: { ...env, NO_COLOR: "1" },
      api,
      tty: true,
    });
    expect(result.calls[0]!.body).toEqual({ name: "mail.acme.com", region: "eu-west-1" });
    expect(result.stdout).toMatch(/dkim\s+TXT\s+dkim\.acme\.com/);
    expect(result.stderr).toContain("isent domains verify dom_1");
  });

  it("verifies, lists, gets and deletes domains", async () => {
    const api = routes({
      "POST /domains/dom_1/verify": domain("dom_1", "verified"),
      "GET /domains": list([domain("dom_1", "verified")]),
      "GET /domains/dom_1": domain("dom_1", "verified"),
      "DELETE /domains/dom_1": { object: "domain", id: "dom_1", deleted: true },
    });
    expect(JSON.parse((await cli(["domains", "verify", "dom_1"], { env, api })).stdout).status).toBe("verified");
    expect(JSON.parse((await cli(["domains", "list"], { env, api })).stdout).data).toHaveLength(1);
    expect(JSON.parse((await cli(["domains", "get", "dom_1"], { env, api })).stdout).id).toBe("dom_1");
    expect(JSON.parse((await cli(["domains", "delete", "dom_1", "-y"], { env, api })).stdout)).toEqual({
      object: "domain",
      id: "dom_1",
      deleted: true,
    });
  });

  it("creates a key and prints its token once", async () => {
    const api = routes({
      "POST /api-keys": {
        object: "api_key",
        id: "key_1",
        name: "CI",
        token_prefix: "is_live_ab12",
        permission: "sending_access",
        domain_id: null,
        last_used_at: null,
        created_at: "2026-12-01T10:00:00.000Z",
        token: "is_live_ab12secret",
      },
    });
    const result = await cli(["keys", "create", "CI", "--permission", "sending_access"], {
      env: { ...env, NO_COLOR: "1" },
      api,
      tty: true,
    });
    expect(result.calls[0]!.body).toEqual({ name: "CI", permission: "sending_access" });
    expect(result.stdout).toContain("is_live_ab12secret");
    expect(result.stderr).toContain("not shown again");
    // JSON output carries the real token too, although the SDK serializes it as "[redacted]".
    expect(JSON.parse((await cli(["keys", "create", "CI"], { env, api })).stdout).token).toBe("is_live_ab12secret");
    expect((await cli(["keys", "create", "CI", "--permission", "admin"], { env, api })).code).toBe(2);
    expect((await cli(["keys", "create"], { env, api })).code).toBe(2);
  });

  it("lists and deletes keys", async () => {
    const api = routes({ "GET /api-keys": list([]), "DELETE /api-keys/key_1": { object: "api_key", id: "key_1", deleted: true } });
    expect((await cli(["keys", "list"], { env, api })).code).toBe(0);
    expect((await cli(["keys", "delete", "key_1", "--yes"], { env, api })).calls[0]!.method).toBe("DELETE");
  });

  it("lists and gets templates", async () => {
    const template = {
      object: "template",
      id: "tpl_1",
      name: "Welcome",
      alias: "welcome",
      subject: "Hi {{name}}",
      from: null,
      reply_to: null,
      html: "<p>Hi</p>",
      text: null,
      variables: [{ key: "name", type: "string", fallback: "there" }],
      status: "published",
      published_version: 3,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
    };
    const api = routes({ "GET /templates": list([template]), "GET /templates/welcome": template });
    expect(JSON.parse((await cli(["templates", "list"], { env, api })).stdout).data[0].alias).toBe("welcome");
    const shown = await cli(["templates", "get", "welcome"], { env: { ...env, NO_COLOR: "1" }, api, tty: true });
    expect(shown.stdout).toMatch(/name\s+string\s+there/);
  });

  it("creates contacts with typed properties, lists, gets and deletes them", async () => {
    const contact = {
      object: "contact",
      id: "con_1",
      email: "amira@example.com",
      first_name: "Amira",
      last_name: null,
      unsubscribed: false,
      properties: { plan: "pro" },
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
    };
    const api = routes({
      "POST /contacts": contact,
      "GET /contacts": list([contact]),
      "GET /contacts/amira@example.com": contact,
      "DELETE /contacts/amira@example.com": { object: "contact", id: "con_1", deleted: true },
    });
    const created = await cli(
      [
        "contacts",
        "create",
        "amira@example.com",
        "--first-name",
        "Amira",
        "--property",
        "plan=pro",
        "--property",
        "seats=5",
        "--property",
        "trial=false",
        "--segment",
        "seg_1",
      ],
      { env, api },
    );
    expect(created.calls[0]!.body).toEqual({
      email: "amira@example.com",
      first_name: "Amira",
      properties: { plan: "pro", seats: 5, trial: false },
      segment_ids: ["seg_1"],
    });
    const listed = await cli(["contacts", "list", "--search", "amira", "--segment", "seg_1"], { env, api });
    expect(listed.calls[0]!.url.search).toBe("?search=amira&segment_id=seg_1");
    expect(JSON.parse((await cli(["contacts", "get", "amira@example.com"], { env, api })).stdout).id).toBe("con_1");
    expect((await cli(["contacts", "delete", "amira@example.com", "--yes"], { env, api })).code).toBe(0);
  });
});

describe("webhooks", () => {
  const webhook = {
    object: "webhook",
    id: "wh_1",
    url: "https://acme.com/hooks",
    description: null,
    events: ["email.delivered"],
    status: "enabled",
    failing_since: null,
    created_at: "2026-12-01T10:00:00.000Z",
  };

  it("creates an endpoint with checked events and prints its secret", async () => {
    const api = routes({ "POST /webhooks": { ...webhook, signing_secret: "whsec_c2VjcmV0" } });
    const result = await cli(["webhooks", "create", "--url", "https://acme.com/hooks", "--event", "email.delivered,email.bounced"], {
      env,
      api,
    });
    expect(result.calls[0]!.body).toEqual({ url: "https://acme.com/hooks", events: ["email.delivered", "email.bounced"] });
    expect(JSON.parse(result.stdout).signingSecret).toBe("whsec_c2VjcmV0");
    const all = await cli(["webhooks", "create", "--url", "https://acme.com/hooks", "--event", "all"], { env, api });
    expect((all.calls[0]!.body as { events: string[] }).events.length).toBeGreaterThan(10);
    expect((await cli(["webhooks", "create", "--url", "https://acme.com/hooks", "--event", "email.nope"], { env, api })).code).toBe(2);
  });

  it("rotates (after confirming), deletes, lists and shows deliveries", async () => {
    const api = routes({
      "POST /webhooks/wh_1/rotate-secret": { ...webhook, signing_secret: "whsec_bmV3" },
      "DELETE /webhooks/wh_1": { object: "webhook", id: "wh_1", deleted: true },
      "GET /webhooks": list([webhook]),
      "GET /webhooks/wh_1/deliveries": list([]),
    });
    expect((await cli(["webhooks", "rotate", "wh_1"], { env, api })).code).toBe(2);
    const rotated = await cli(["webhooks", "rotate", "wh_1", "--yes"], { env, api });
    expect(rotated.code).toBe(0);
    expect(JSON.parse(rotated.stdout).signingSecret).toBe("whsec_bmV3");
    expect((await cli(["webhooks", "delete", "wh_1", "--yes"], { env, api })).code).toBe(0);
    expect(JSON.parse((await cli(["webhooks", "list"], { env, api })).stdout).data[0].id).toBe("wh_1");
    expect((await cli(["webhooks", "deliveries", "wh_1", "--limit", "10"], { env, api })).calls[0]!.url.search).toBe("?limit=10");
  });
});

describe("logs tail", () => {
  it("shows the latest emails, then new ones and status changes, until Ctrl-C", async () => {
    const pages = [
      list([email("em_2", "queued"), email("em_1", "delivered")]),
      list([email("em_3", "queued"), email("em_2", "delivered"), email("em_1", "delivered")]),
      list([email("em_3", "bounced"), email("em_2", "delivered"), email("em_1", "delivered")]),
    ];
    let poll = 0;
    const result = await cli(["logs", "tail", "-n", "1"], {
      env,
      api: () => json(pages[Math.min(poll++, pages.length - 1)]),
      onSleep: (count) => count === 3,
    });
    expect(result.code).toBe(0);
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((e) => [e.event, e.email.id, e.previousStatus, e.email.status])).toEqual([
      ["email", "em_2", null, "queued"],
      ["status_changed", "em_2", "queued", "delivered"],
      ["email", "em_3", null, "queued"],
      ["status_changed", "em_3", "queued", "bounced"],
    ]);
  });

  /** Sent emails as the API lists them; `send(n)` adds n, each one second newer than the last. */
  function outbox() {
    const all: ReturnType<typeof email>[] = [];
    let clock = Date.parse("2026-12-03T10:00:00.000Z");
    const send = (n: number) => {
      for (let i = 0; i < n; i++) {
        clock += 1000;
        all.push(email(`em_${String(all.length + 1).padStart(4, "0")}`, "queued", { created_at: new Date(clock).toISOString() }));
      }
    };
    return { all, send };
  }
  const parse = (stdout: string) =>
    stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  it("reports every email of a 300-email burst, oldest first, once each", async () => {
    const box = outbox();
    box.send(40); // already sent: shown only as the last -n
    const result = await cli(["logs", "tail", "-n", "2"], {
      env,
      api: (call) => json(newestFirst(box.all, call.url)),
      onSleep: (count) => {
        if (count === 1) box.send(300);
        if (count === 2) {
          box.send(4);
          box.all[45]!.status = "delivered"; // a status change in an email already reported
        }
        return count > 3;
      },
    });
    expect(result.code).toBe(0);
    const events = parse(result.stdout);
    const fresh = events.filter((e) => e.event === "email").map((e) => e.email.id);
    expect(fresh).toEqual([...box.all.slice(38, 40), ...box.all.slice(40)].map((e) => e.id));
    expect(fresh).toHaveLength(306);
    expect(new Set(fresh).size).toBe(fresh.length);
    // The changed email was read again only if a poll reached it; the new ones never repeat as changes.
    for (const e of events.filter((e) => e.event === "status_changed")) expect(e.email.id).toBe(box.all[45]!.id);
  });

  it("drops a range whose page failed and reads it whole on the next poll, without duplicates", async () => {
    const box = outbox();
    box.send(3);
    // The SDK retries a GET twice itself: three failures in a row reach the CLI.
    let failures = 0;
    const result = await cli(["logs", "tail", "-n", "0"], {
      env,
      api: (call) => {
        if (failures > 0 && call.url.searchParams.get("after")) {
          failures--;
          throw new TypeError("fetch failed");
        }
        return json(newestFirst(box.all, call.url));
      },
      onSleep: (count) => {
        if (count === 1) {
          box.send(300);
          failures = 3;
        }
        if (count === 2) box.send(5);
        return count > 4;
      },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Retrying");
    const fresh = parse(result.stdout)
      .filter((e) => e.event === "email")
      .map((e) => e.email.id);
    expect(fresh).toEqual(box.all.slice(3).map((e) => e.id));
    expect(fresh).toHaveLength(305);
  });

  it("keeps going through network errors and stops on an auth error", async () => {
    let poll = 0;
    const flaky = await cli(["logs", "tail", "-n", "0"], {
      env,
      api: () => {
        poll++;
        // The SDK retries a GET twice: three failures in a row make one failed poll.
        if (poll >= 2 && poll <= 4) throw new TypeError("fetch failed");
        return json(list([email(`em_${poll}`)]));
      },
      onSleep: (count) => count === 3,
    });
    expect(flaky.code).toBe(0);
    expect(flaky.stderr).toContain("Retrying");
    expect(flaky.sleeps.slice(0, 3)).toEqual([2000, 4000, 2000]);
    let calls = 0;
    const revoked = await cli(["logs", "tail"], {
      env,
      api: () => (calls++ === 0 ? json(list([])) : apiError(401, "invalid_api_key", "Revoked.")),
    });
    expect(revoked.code).toBe(3);
  });
});
