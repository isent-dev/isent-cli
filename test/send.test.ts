import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { splitAddresses } from "../src/command";
import { apiError, cli, email, json, KEY, routes, tempDir } from "./helpers";

const env = { ISENT_API_KEY: KEY };
const sent = () => json({ id: "em_1" });
const base = ["send", "--from", "Acme <hello@mail.acme.com>", "--to", "amira@example.com", "--subject", "Hi"];

describe("isent send", () => {
  it("sends with every field, in the API's own names", async () => {
    const result = await cli(
      [
        ...base,
        "--text",
        "Hello",
        "--html",
        "<p>Hello</p>",
        "--to",
        "b@example.com,c@example.com",
        "--cc",
        "d@example.com",
        "--bcc",
        "e@example.com",
        "--reply-to",
        "support@acme.com",
        "--tag",
        "category=welcome",
        "--header",
        "X-Entity-Ref-ID: 123",
        "--scheduled-at",
        "in 1 hour",
        "--idempotency-key",
        "welcome-42",
      ],
      { env, api: sent },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: "em_1" });
    const call = result.calls[0]!;
    expect(`${call.method} ${call.url.pathname}`).toBe("POST /v1/emails");
    expect(call.headers["idempotency-key"]).toBe("welcome-42");
    expect(call.body).toEqual({
      from: "Acme <hello@mail.acme.com>",
      to: ["amira@example.com", "b@example.com", "c@example.com"],
      subject: "Hi",
      text: "Hello",
      html: "<p>Hello</p>",
      cc: ["d@example.com"],
      bcc: ["e@example.com"],
      reply_to: ["support@acme.com"],
      tags: [{ name: "category", value: "welcome" }],
      headers: { "X-Entity-Ref-ID": "123" },
      scheduled_at: "in 1 hour",
    });
  });

  it("generates an idempotency key when none is given", async () => {
    const result = await cli([...base, "--text", "Hello"], { env, api: sent });
    expect(result.calls[0]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reads --html or --text from stdin with -, and bodies from files", async () => {
    const piped = await cli([...base, "--html", "-"], { env, api: sent, stdin: "<h1>From stdin</h1>" });
    expect((piped.calls[0]!.body as { html: string }).html).toBe("<h1>From stdin</h1>");
    const dir = tempDir();
    writeFileSync(join(dir, "welcome.html"), "<p>From a file</p>");
    writeFileSync(join(dir, "welcome.txt"), "From a file");
    const files = await cli([...base, "--html-file", "welcome.html", "--text-file", "welcome.txt"], { env, api: sent, cwd: dir });
    expect(files.calls[0]!.body).toMatchObject({ html: "<p>From a file</p>", text: "From a file" });
    expect((await cli([...base, "--html", "-", "--text", "-"], { env, api: sent })).code).toBe(2);
    expect((await cli([...base, "--html", "x", "--html-file", "y"], { env, api: sent })).code).toBe(2);
    expect((await cli([...base, "--html-file", "missing.html"], { env, api: sent, cwd: dir })).code).toBe(2);
  });

  it("attaches files, base64-encoded by the SDK", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "invoice.pdf"), "pdf-bytes");
    const result = await cli([...base, "--text", "Attached", "--attach", "invoice.pdf"], { env, api: sent, cwd: dir });
    expect(result.code).toBe(0);
    expect((result.calls[0]!.body as { attachments: unknown }).attachments).toEqual([
      { filename: "invoice.pdf", content: Buffer.from("pdf-bytes").toString("base64") },
    ]);
    const missing = await cli([...base, "--text", "x", "--attach", "nope.pdf"], { env, api: sent, cwd: dir });
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderr).error.name).toBe("invalid_attachment");
    expect(missing.calls).toHaveLength(0);
  });

  it("pairs inline files with a bare content ID while keeping regular attachments intact", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "br=and.png"), "png");
    writeFileSync(join(cwd, "terms.txt"), "terms");
    const html = '<img src="cid:logo@example.com">';
    const result = await cli([...base, "--html", html, "--attach", "terms.txt", "--inline", "logo@example.com=br=and.png"], {
      env,
      api: sent,
      cwd,
    });
    expect(result.code).toBe(0);
    expect(result.calls[0]?.body).toMatchObject({
      html,
      attachments: [
        { filename: "terms.txt", content: "dGVybXM=" },
        { filename: "br=and.png", content: "cG5n", content_id: "logo@example.com" },
      ],
    });
  });

  it("rejects malformed or repeated inline IDs before reading files", async () => {
    for (const args of [
      ["logo"],
      ["=path"],
      ["logo="],
      ["cid:logo=path"],
      ["<logo>=path"],
      [`${"a".repeat(79)}=path`],
      ["logo=a", "--inline", "logo=b"],
    ]) {
      const result = await cli([...base, "--html", "Hi", "--inline", ...args], { env, api: sent });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
  });

  it("shows optional content IDs in sent message metadata", async () => {
    const api = () =>
      json(
        email("em_1", "delivered", {
          events: [],
          attachments: [
            { filename: "logo.png", size: 3, contentType: "image/png", content_id: "logo" },
            { filename: "terms.txt", size: 5, contentType: "text/plain" },
          ],
        }),
      );
    const detail = await cli(["emails", "get", "em_1"], { env: { ...env, NO_COLOR: "1" }, api, tty: true });
    expect(detail.stdout).toContain("logo.png (3 B) cid:logo");
    expect(detail.stdout).toContain("terms.txt (5 B)");
  });

  it("sends a template with variables", async () => {
    const result = await cli(["send", "--to", "amira@example.com", "--template", "welcome", "--var", "name=Amira", "--var", "plan=Pro"], {
      env,
      api: sent,
    });
    expect(result.calls[0]!.body).toEqual({
      to: ["amira@example.com"],
      template: { id: "welcome", variables: { name: "Amira", plan: "Pro" } },
    });
  });

  it("refuses an incomplete email before calling the API", async () => {
    for (const argv of [
      ["send", "--from", "a@x.dev", "--subject", "Hi", "--text", "x"],
      ["send", "--to", "a@x.dev", "--subject", "Hi", "--text", "x"],
      ["send", "--to", "a@x.dev", "--from", "a@x.dev", "--subject", "Hi"],
      [...base, "--text", "x", "--var", "a=b"],
      [...base, "--text", "x", "--tag", "novalue"],
    ]) {
      const result = await cli(argv, { env, api: sent });
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
  });

  it("prints a human confirmation on a terminal", async () => {
    const result = await cli([...base, "--text", "Hello"], { env: { ...env, NO_COLOR: "1" }, api: sent, tty: true });
    expect(result.stdout).toBe("✓ Sent: em_1 to amira@example.com\n");
  });

  it("reports the API's error with its name and request id", async () => {
    const result = await cli([...base, "--text", "Hello"], {
      env,
      api: () => apiError(422, "invalid_from_address", "Verify mail.acme.com first.", "req_9"),
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { name: "invalid_from_address", message: "Verify mail.acme.com first.", statusCode: 422, requestId: "req_9" },
    });
  });
});

describe("address lists", () => {
  it("splits on commas only between addresses (RFC 5322)", () => {
    expect(splitAddresses("a@x.dev, b@x.dev,c@x.dev")).toEqual(["a@x.dev", "b@x.dev", "c@x.dev"]);
    expect(splitAddresses('"Doe, Jane" <jane@x.dev>, bo@x.dev')).toEqual(['"Doe, Jane" <jane@x.dev>', "bo@x.dev"]);
    expect(splitAddresses('"Jane \\"JD, Jr\\" Doe" <jane@x.dev>')).toEqual(['"Jane \\"JD, Jr\\" Doe" <jane@x.dev>']);
    expect(splitAddresses("Jane <jane@x.dev>,<bo@x.dev>")).toEqual(["Jane <jane@x.dev>", "<bo@x.dev>"]);
    expect(splitAddresses('<"odd,local"@x.dev>, Bo <bo@x.dev>')).toEqual(['<"odd,local"@x.dev>', "Bo <bo@x.dev>"]);
    expect(splitAddresses("jane@x.dev (Doe, Jane (home)), bo@x.dev")).toEqual(["jane@x.dev (Doe, Jane (home))", "bo@x.dev"]);
    expect(splitAddresses(" , a@x.dev,, ,b@x.dev, ")).toEqual(["a@x.dev", "b@x.dev"]);
    expect(splitAddresses("")).toEqual([]);
  });

  it("refuses an address list with an unclosed quote, bracket or comment", () => {
    expect(() => splitAddresses('"Doe, Jane <jane@x.dev>')).toThrow(/quote/);
    expect(() => splitAddresses("Jane <jane@x.dev, bo@x.dev")).toThrow(/angle bracket/);
    expect(() => splitAddresses("jane@x.dev (Doe, Jane")).toThrow(/comment/);
  });

  it("takes each --to, --cc, --bcc and --reply-to as a whole list, and repeated flags add up", async () => {
    const result = await cli(
      [
        "send",
        "--from",
        '"Acme, Inc." <hello@mail.acme.com>',
        "--subject",
        "Hi",
        "--text",
        "Hi",
        "--to",
        '"Doe, Jane" <jane@example.com>, bo@example.com',
        "--to",
        '"Cy \\"C, J\\" Ray" <cy@example.com>',
        "--to",
        ",",
        "--cc",
        '"Ops, Team" <ops@example.com>,,',
        "--bcc",
        "<audit@example.com>",
        "--reply-to",
        '"Support, Acme" <support@acme.com>, help@acme.com',
      ],
      { env, api: sent },
    );
    expect(result.code).toBe(0);
    expect(result.calls[0]!.body).toMatchObject({
      from: '"Acme, Inc." <hello@mail.acme.com>',
      to: ['"Doe, Jane" <jane@example.com>', "bo@example.com", '"Cy \\"C, J\\" Ray" <cy@example.com>'],
      cc: ['"Ops, Team" <ops@example.com>'],
      bcc: ["<audit@example.com>"],
      reply_to: ['"Support, Acme" <support@acme.com>', "help@acme.com"],
    });
  });

  it("is a usage error when a list does not parse", async () => {
    const result = await cli([...base, "--text", "x", "--cc", '"Doe, Jane <jane@example.com>'], { env, api: sent });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--cc");
    expect(result.calls).toHaveLength(0);
  });
});

describe("emails simulate", () => {
  const args = ["emails", "simulate", "--from", "user@example.com", "--to", "help@example.com", "--subject", "Hi"];
  it("uses the sandbox and preserves variable names, stdin text and the event payload", async () => {
    const sandbox = {
      id: "em_test_1",
      preview: { subject: "Hi", text: "Hello", html: null },
      event: { type: "email.delivered", created_at: "2026-12-01T10:00:00.000Z", data: { email_id: "em_1" } },
    };
    const api = routes({ "POST /sandbox/emails": sandbox });
    const result = await cli([...args, "--event", "email.delivered", "--text", "-", "--var", "FirstName=Lee"], {
      env: { ISENT_API_KEY: KEY },
      stdin: "Hello",
      api,
    });
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]!.body).toEqual({
      from: "user@example.com",
      to: ["help@example.com"],
      subject: "Hi",
      text: "Hello",
      event: "email.delivered",
      variables: { FirstName: "Lee" },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      id: sandbox.id,
      preview: sandbox.preview,
      event: { type: sandbox.event.type, createdAt: sandbox.event.created_at, data: sandbox.event.data },
    });
  });

  it("rejects unknown events or missing message bodies before any request", async () => {
    for (const flags of [
      ["--event", "email.sent", "--text", "Hi"],
      ["--event", "email.received"],
    ]) {
      const result = await cli([...args, ...flags], { env: { ISENT_API_KEY: KEY } });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
  });
});
