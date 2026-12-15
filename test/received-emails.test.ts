import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiError, cli, LIVE_KEY, list, routes, tempDir } from "./helpers";

const env = { ISENT_API_KEY: LIVE_KEY, NO_COLOR: "1" };
const message = {
  object: "email",
  id: "em_123",
  direction: "inbound",
  from: "sender@example.com",
  to: ["help@example.com"],
  envelope_recipient: "help+test@example.com",
  subject: "Invoice",
  domain_id: "dom_1",
  received_at: "2026-12-01T10:00:00.000Z",
};
const download = ["received-emails", "download", "em/a", "att?#"];
const bytes = Uint8Array.of(0, 255, 13, 10, 128);
const attachment = routes({
  "GET /received-emails/em%2Fa/attachments/att%3F%23": () =>
    new Response(bytes, {
      headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="ignored"' },
    }),
});

describe("received-emails", () => {
  it("forwards all filters, keeps literal query characters, and shows the next page", async () => {
    const api = routes({ "GET /received-emails": list([message], true) });
    const args = ["--recipient", "help+test@example.com", "--domain-id", "dom_1", "--query", "A & B", "--after", "em_456", "--limit", "4"];
    const result = await cli(["received-emails", "list", ...args], { env, api, tty: true });
    expect(result.code).toBe(0);
    expect(Object.fromEntries(result.calls[0]!.url.searchParams)).toEqual({
      recipient: "help+test@example.com",
      domain_id: "dom_1",
      query: "A & B",
      after: "em_456",
      limit: "4",
    });
    expect(result.stdout).toContain("help+test@example.com");
    expect(result.stderr).toContain("--after em_123");
    expect((await cli(["received-emails", "list", "--limit", "101"], { env, api })).code).toBe(2);
  });

  it("shows text and available attachment IDs, preserving headers and HTML in JSON", async () => {
    const api = routes({
      "GET /received-emails/em%2Fa": {
        ...message,
        cc: [],
        reply_to: [],
        text: "Hello\u001b[2J\nWorld",
        html: "<b>Hello</b>",
        headers: { X_Custom: "keep" },
        message_id: null,
        in_reply_to: null,
        error: null,
        attachments: [
          { id: "att_1", filename: "invoice.pdf", content_type: "application/pdf", size: 5, available: true },
          { id: null, filename: "expired.txt", content_type: "text/plain", size: 10, available: false },
        ],
      },
    });
    const args = ["received-emails", "get", "em/a"];
    const tty = await cli(args, { env, api, tty: true });
    expect(tty.code).toBe(0);
    expect(tty.stdout).toContain("Hello\nWorld");
    expect(tty.stdout).toContain("att_1");
    expect(tty.stdout).toContain("unavailable");
    const detail = await cli(args, { env, api });
    expect(JSON.parse(detail.stdout)).toMatchObject({ html: "<b>Hello</b>", headers: { X_Custom: "keep" } });
  });

  it("saves the exact bytes to the chosen path and prints only metadata", async () => {
    const cwd = tempDir();
    const file = join(cwd, "test.bin");
    const result = await cli([...download, "--output", "test.bin"], { env, cwd, api: attachment });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: "em/a", attachmentId: "att?#", output: "test.bin", size: bytes.byteLength });
    expect(readFileSync(file)).toEqual(Buffer.from(bytes));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    expect(existsSync(join(cwd, "ignored"))).toBe(false);
  });

  it("prints a confirmation without raw bytes on a terminal", async () => {
    const result = await cli([...download, "-o", "test.bin"], { env, cwd: tempDir(), api: attachment, tty: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Saved 5 bytes to test.bin.\n");
    expect(result.calls[0]!.headers.accept).toBe("application/octet-stream");
  });

  it("refuses stdout, missing output and existing files", async () => {
    for (const args of [[], ["--output", "-"]]) {
      const result = await cli([...download, ...args], { env, api: attachment });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
    }
    const cwd = tempDir();
    writeFileSync(join(cwd, "old.bin"), "old");
    const result = await cli([...download, "-o", "old.bin"], { env, cwd, api: attachment });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error.name).toBe("file_exists");
    expect(readFileSync(join(cwd, "old.bin"), "utf8")).toBe("old");
  });

  it("returns the API error without creating a file", async () => {
    const cwd = tempDir();
    const api = () => apiError(404, "not_found", "Attachment unavailable.");
    const result = await cli([...download, "-o", "missing.bin"], { env, cwd, api });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({ name: "not_found", message: "Attachment unavailable." });
    expect(existsSync(join(cwd, "missing.bin"))).toBe(false);
  });
});
