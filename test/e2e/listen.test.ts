import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { verifyWebhook } from "@isent/isent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort, spawnCli, waitFor } from "./helpers";

const delivery = (id: string, type: string) => ({
  object: "webhook_delivery",
  id,
  webhook_id: "wh_1",
  event_id: `evt_${id}`,
  event_type: type,
  status: "succeeded",
  attempt: 1,
  response_status: 200,
  response_body: null,
  duration_ms: 12,
  next_attempt_at: null,
  last_attempt_at: null,
  created_at: new Date().toISOString(),
  payload: { type, created_at: new Date().toISOString(), data: { email_id: `em_${id}` } },
});

let api: Server;
let receiver: Server;
let apiUrl: string;
let receiverUrl: string;
const received: { headers: IncomingHttpHeaders; body: string }[] = [];
let deliveries: object[] = [delivery("d_0", "email.sent")];

const listen = (server: Server, port: number) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

beforeAll(async () => {
  api = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== "Bearer is_test_e2e0123456789") {
      res.statusCode = 401;
      return res.end(JSON.stringify({ statusCode: 401, name: "invalid_api_key", message: "No." }));
    }
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/v1/webhooks")
      return res.end(
        JSON.stringify({
          object: "list",
          has_more: false,
          data: [
            {
              object: "webhook",
              id: "wh_1",
              url: "https://acme.com/hooks",
              description: null,
              events: ["email.delivered"],
              status: "enabled",
              failing_since: null,
              created_at: new Date().toISOString(),
            },
          ],
        }),
      );
    if (path === "/v1/webhooks/wh_1/deliveries") return res.end(JSON.stringify({ object: "list", has_more: false, data: deliveries }));
    res.statusCode = 404;
    res.end(JSON.stringify({ statusCode: 404, name: "not_found", message: path }));
  });
  receiver = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  const [a, r] = [await freePort(), await freePort()];
  await listen(api, a);
  await listen(receiver, r);
  apiUrl = `http://127.0.0.1:${a}/v1`;
  receiverUrl = `http://127.0.0.1:${r}/hooks`;
});

afterAll(() => {
  api?.close();
  receiver?.close();
});

describe("isent webhooks listen against a local receiver", () => {
  it("forwards new events signed with the printed secret, and stops cleanly on Ctrl-C", async () => {
    const child = spawnCli(["webhooks", "listen", "--forward-to", receiverUrl, "--interval", "300ms", "--json"], {
      ISENT_API_KEY: "is_test_e2e0123456789",
      ISENT_BASE_URL: apiUrl,
    });
    await waitFor(() => child.stdoutText().includes('"event":"ready"'));
    const ready = JSON.parse(child.stdoutText().split("\n")[0] as string);
    expect(ready).toMatchObject({ event: "ready", webhookId: "wh_1", forwardTo: new URL(receiverUrl).origin });
    expect(ready.secret).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/);

    // Two events arrive after the start; the one before it (d_0) is never forwarded.
    deliveries = [delivery("d_2", "email.bounced"), delivery("d_1", "email.delivered"), ...deliveries];
    await waitFor(() => received.length >= 2);
    await new Promise((r) => setTimeout(r, 700));
    expect(received.map((r) => r.headers["webhook-id"])).toEqual(["evt_d_1", "evt_d_2"]);
    for (const request of received) {
      const event = await verifyWebhook({
        payload: request.body,
        headers: request.headers as Record<string, string>,
        secret: ready.secret,
      });
      expect(event.type).toMatch(/^email\./);
    }

    child.kill("SIGINT");
    const { code, stdout } = await child.done;
    expect(code).toBe(0);
    const forwarded = stdout
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
    expect(forwarded.map((f) => [f.event, f.eventId, f.status])).toEqual([
      ["forwarded", "evt_d_1", 200],
      ["forwarded", "evt_d_2", 200],
    ]);
  });
});
