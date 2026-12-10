import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM smoke script has no .d.ts
import { extractMailbox, hasExpectedRecipient } from "../scripts/smoke.mjs";

const root = join(__dirname, "..");

describe("smoke recipient parser conformance", () => {
  it("matches all 77 shared RFC 5322 single-mailbox vectors", () => {
    const vectors = JSON.parse(readFileSync(join(root, "tests/contract/smoke-mailbox-vectors.json"), "utf8")) as Array<{
      input: string;
      expected: string;
    }>;
    expect(vectors.length).toBeGreaterThanOrEqual(77);
    for (const { input, expected } of vectors) {
      expect(extractMailbox(input), input).toBe(expected);
    }
  });

  it("matches all 15 shared recipient-list vectors", () => {
    const vectors = JSON.parse(readFileSync(join(root, "tests/contract/smoke-recipient-list-vectors.json"), "utf8")) as Array<{
      recipients: unknown;
      to: string;
      expected: boolean;
    }>;
    expect(vectors.length).toBeGreaterThanOrEqual(15);
    for (const { recipients, to, expected } of vectors) {
      expect(hasExpectedRecipient(recipients, to), JSON.stringify({ recipients, to })).toBe(expected);
    }
  });
});
