import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { run } from "../src/run";
import { json, testContext } from "./helpers";

describe("workspace commands", () => {
  it("signs in with PKCE and an exact loopback callback, lists tools, refreshes and invokes tools, and revokes on logout", async () => {
    let now = Date.now();
    let redirect = "";
    let challenge = "";
    let toolsCalled = 0;
    let revoked = false;
    let refreshed = false;
    const t = testContext({
      now: () => now,
      api({ body, headers, method, redirect: redirectMode, url }) {
        expect(redirectMode).toBe("error");
        if (url.pathname === "/api/oauth/register") {
          const registration = body as { redirect_uris: string[] };
          redirect = registration.redirect_uris[0]!;
          expect(new URL(redirect).hostname).toBe("127.0.0.1");
          return json({ client_id: "workspace-client" }, 201);
        }
        if (url.pathname === "/api/oauth/token") {
          const grant = new URLSearchParams(body as string);
          expect(grant.get("resource")).toBe("https://app.test/mcp");
          if (grant.get("grant_type") === "authorization_code") {
            expect(grant.get("redirect_uri")).toBe(redirect);
            expect(grant.get("code")).toBe("workspace-code");
            expect(createHash("sha256").update(grant.get("code_verifier")!).digest("base64url")).toBe(challenge);
            return json({ access_token: "is_oat_one", refresh_token: "is_ort_one", expires_in: 3600 });
          }
          expect(grant.get("refresh_token")).toBe("is_ort_one");
          refreshed = true;
          return json({ access_token: "is_oat_two", refresh_token: "is_ort_two", expires_in: 3600 });
        }
        if (url.pathname === "/api/oauth/revoke") {
          expect(new URLSearchParams(body as string).get("token")).toBe("is_ort_two");
          revoked = true;
          return json({});
        }
        expect(url.origin + url.pathname).toBe("https://app.test/mcp");
        expect(headers.authorization).toBe(refreshed ? "Bearer is_oat_two" : "Bearer is_oat_one");
        if (method !== "POST") return json({}, 405);
        const rpc = body as { id?: string | number; method: string; params?: { protocolVersion?: string; arguments?: unknown } };
        if (!Object.hasOwn(rpc, "id")) return new Response(null, { status: 202 });
        if (rpc.method === "server/discover") return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unsupported" } });
        if (rpc.method === "initialize") {
          return json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: rpc.params?.protocolVersion,
              serverInfo: { name: "isent", version: "test" },
              capabilities: { tools: {} },
            },
          });
        }
        if (rpc.method === "tools/list")
          return json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "inboxes_list", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
                { name: "inboxes_delete_threads", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
              ],
            },
          });
        toolsCalled += 1;
        expect(rpc.params?.arguments).toEqual({});
        return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: { data: [{ id: "inb_test" }] } } });
      },
      async exec({ args }) {
        const authorize = new URL(args.at(-1)!);
        expect(authorize.origin + authorize.pathname).toBe("https://app.test/api/oauth/authorize");
        expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
        challenge = authorize.searchParams.get("code_challenge")!;
        const callback = new URL(redirect);
        callback.search = new URLSearchParams({ code: "workspace-code", state: "invalid", iss: "https://app.test" }).toString();
        expect((await fetch(callback)).status).toBe(404);
        callback.searchParams.set("state", authorize.searchParams.get("state")!);
        expect((await fetch(callback)).status).toBe(200);
        return { code: 0, stdout: "", stderr: "" };
      },
      platform: "darwin",
    });

    const login = await run(["workspace", "login", "--profile", "acme"], t.ctx);
    expect(login, t.out().stderr).toBe(0);
    expect(await run(["workspace", "tools", "--profile", "acme"], t.ctx)).toBe(0);
    expect(t.out().stdout).toContain("inboxes_list");
    expect(await run(["workspace", "call", "inboxes_delete_threads", "--profile", "acme"], t.ctx)).toBe(2);
    expect(toolsCalled).toBe(0);

    now += 3600_000;
    expect(await run(["workspace", "call", "inboxes_list", "--profile", "acme"], t.ctx)).toBe(0);
    expect(t.out().stdout).toContain("inb_test");
    expect(t.out().stdout).not.toContain("is_oat_");
    expect(t.out().stderr).not.toContain("is_ort_");
    expect(toolsCalled).toBe(1);
    expect(refreshed).toBe(true);
    expect(await run(["workspace", "logout", "--profile", "acme"], t.ctx)).toBe(0);
    expect(revoked).toBe(true);
    expect(await run(["workspace", "tools", "--profile", "acme"], t.ctx)).toBe(3);
  });
});
