import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnCli, startPrism } from "./helpers";

let prism: Awaited<ReturnType<typeof startPrism>>;
let env: Record<string, string>;

beforeAll(async () => {
  prism = await startPrism();
  env = { ISENT_API_KEY: "is_test_e2e0123456789", ISENT_BASE_URL: `${prism.url}` };
});
afterAll(() => prism?.stop());

describe("isent send against Prism (the OpenAPI contract)", () => {
  it("sends, and prints the id as JSON", async () => {
    const { code, stdout, stderr } = await spawnCli(
      ["send", "--from", "Acme <hello@mail.acme.com>", "--to", "amira@example.com", "--subject", "Hi", "--text", "Hello", "--json"],
      env,
    ).done;
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ id: expect.any(String) });
  });

  it("sends HTML from stdin, a scheduled time, tags, headers and an attachment", async () => {
    const file = join(tmpdir(), `isent-e2e-${process.pid}.txt`);
    writeFileSync(file, "attached");
    const { code, stdout, stderr } = await spawnCli(
      [
        "send",
        "--from",
        "hello@mail.acme.com",
        "--to",
        "amira@example.com,b@example.com",
        "--cc",
        "c@example.com",
        "--subject",
        "Welcome",
        "--html",
        "-",
        "--scheduled-at",
        "in 1 hour",
        "--tag",
        "category=welcome",
        "--header",
        "X-Entity-Ref-ID: 42",
        "--attach",
        file,
        "--idempotency-key",
        "e2e-welcome-1",
      ],
      env,
      "<h1>Welcome</h1>",
    ).done;
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout).id).toEqual(expect.any(String));
  });

  it("sends a template", async () => {
    const { code } = await spawnCli(["send", "--to", "amira@example.com", "--template", "welcome", "--var", "name=Amira"], env).done;
    expect(code).toBe(0);
  });

  it("lists emails and domains, and runs doctor", async () => {
    for (const args of [
      ["emails", "list", "--limit", "5"],
      ["domains", "list"],
      ["webhooks", "list"],
      ["contacts", "list"],
      ["templates", "list"],
    ]) {
      const { code, stdout } = await spawnCli(args, env).done;
      expect(code, args.join(" ")).toBe(0);
      expect(JSON.parse(stdout).object).toBe("list");
    }
    const doctor = await spawnCli(["doctor"], env).done;
    expect(JSON.parse(doctor.stdout).checks[0]).toMatchObject({ name: "API", status: "ok" });
  });

  it("exits 2 on a usage error without calling the API", async () => {
    const { code, stderr } = await spawnCli(["send", "--to", "amira@example.com"], env).done;
    expect(code).toBe(2);
    expect(JSON.parse(stderr).error.name).toBe("usage");
  });
});
