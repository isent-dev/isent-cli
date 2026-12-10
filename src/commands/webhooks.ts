import { randomBytes } from "node:crypto";
import { signWebhook, WEBHOOK_EVENT_TYPES, type Webhook, type WebhookDelivery, type WebhookEventType } from "@isent/isent";
import { arg, type Command, confirm, duration, int, list, PAGE, str, YES } from "../command";
import { usage } from "../errors";
import { follow } from "../follow";
import { formatTime } from "../output";
import { apiClient, requireSession, unwrap } from "../session";
import { VERSION } from "../version";
import { morePages } from "./emails";

function events(values: Parameters<typeof list>[0]): WebhookEventType[] {
  const requested = list(values, "event");
  if (requested.length === 0) throw usage("Missing --event.", `Events: all, ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  if (requested.includes("all")) return [...WEBHOOK_EVENT_TYPES];
  const unknown = requested.filter((e) => !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(e));
  if (unknown.length) throw usage(`Unknown event ${unknown.join(", ")}.`, `Events: all, ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  return requested as WebhookEventType[];
}

export const webhooksList: Command = {
  name: "webhooks list",
  summary: "List webhook endpoints.",
  async run({ ctx, out, flags }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(apiClient(ctx, session.key).webhooks.list({ signal: ctx.signal }));
    out.result(page, () =>
      out.table(
        page.data,
        [
          { header: "ID", value: (w) => w.id },
          { header: "STATUS", value: (w) => w.status, paint: (t) => out.status(t) },
          { header: "URL", value: (w) => w.url },
          { header: "EVENTS", value: (w) => (w.events.length === WEBHOOK_EVENT_TYPES.length ? "all" : w.events) },
        ],
        "No webhook endpoints. Add one: isent webhooks create --url <url> --event all",
      ),
    );
  },
};

export const webhooksCreate: Command = {
  name: "webhooks create",
  summary: "Add a webhook endpoint. Its signing secret is shown once.",
  options: {
    url: { type: "string", value: "URL", description: "Where to send events (https)." },
    event: {
      type: "string",
      multiple: true,
      value: "TYPE",
      description: "An event to send (repeatable, or comma-separated); all for every one.",
    },
    description: { type: "string", value: "TEXT", description: "What the endpoint is for." },
  },
  async run({ ctx, out, flags, values }) {
    const url = str(values, "url");
    if (!url) throw usage("Missing --url.");
    const selected = events(values);
    const session = await requireSession(ctx, flags);
    const webhook = await unwrap(
      apiClient(ctx, session.key).webhooks.create(
        { url, events: selected, ...(str(values, "description") && { description: str(values, "description") }) },
        { signal: ctx.signal },
      ),
    );
    // The SDK serializes the signing secret as "[redacted]"; a plain copy prints it, which is what this command is for.
    out.result({ ...webhook }, () => {
      out.line(`${out.c.green("✓")} Added ${out.c.bold(webhook.id)} → ${webhook.url}`);
      out.line();
      out.line(webhook.signingSecret);
      out.line();
      out.note(out.c.yellow("Copy the signing secret now: it is not shown again (`isent webhooks rotate` makes a new one)."));
    });
  },
};

export const webhooksDelete: Command = {
  name: "webhooks delete",
  summary: "Delete a webhook endpoint.",
  args: "<id>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Delete the webhook endpoint ${id}?`);
    const deleted = await unwrap(apiClient(ctx, session.key).webhooks.remove(id, { signal: ctx.signal }));
    out.result(deleted, () => out.line(`${out.c.green("✓")} Deleted ${out.c.bold(deleted.id)}.`));
  },
};

export const webhooksRotate: Command = {
  name: "webhooks rotate",
  summary: "Replace an endpoint's signing secret. The old one stops working at once.",
  args: "<id>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Rotate the signing secret of ${id}? Deliveries signed with the old one stop verifying.`);
    const webhook = await unwrap(apiClient(ctx, session.key).webhooks.rotateSecret(id, { signal: ctx.signal }));
    out.result({ ...webhook }, () => {
      out.line(`${out.c.green("✓")} New signing secret for ${out.c.bold(webhook.id)}:`);
      out.line();
      out.line(webhook.signingSecret);
      out.line();
      out.note(out.c.yellow("Copy it now: it is not shown again."));
    });
  },
};

export const webhooksDeliveries: Command = {
  name: "webhooks deliveries",
  summary: "List an endpoint's deliveries, newest first (one page).",
  args: "<id>",
  options: PAGE,
  async run({ ctx, out, flags, values, args }) {
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    const page = await unwrap(
      apiClient(ctx, session.key).webhooks.deliveries.list(
        id,
        { limit: int(values, "limit", { min: 1, max: 100 }), after: str(values, "after") },
        { signal: ctx.signal },
      ),
    );
    out.result(page, () => {
      out.table(
        page.data,
        [
          { header: "ID", value: (d) => d.id },
          { header: "EVENT", value: (d) => d.eventType },
          { header: "STATUS", value: (d) => d.status, paint: (t) => out.status(t) },
          { header: "ATTEMPT", value: (d) => d.attempt },
          { header: "RESPONSE", value: (d) => d.responseStatus },
          { header: "CREATED", value: (d) => formatTime(d.createdAt) },
        ],
        "No deliveries yet.",
      );
      morePages(out, `isent webhooks deliveries ${id}`, page.hasMore, page.data.at(-1)?.id);
    });
  },
};

/** A fresh `whsec_` secret: 24 random bytes, base64. */
export function newSecret(): string {
  // node:crypto, not the global: Node 18 has no globalThis.crypto by default.
  return `whsec_${randomBytes(24).toString("base64")}`;
}

/** `--secret` as given, once the SDK has signed with it: a secret it cannot decode is refused here, not at the first event. */
async function checkSecret(secret: string): Promise<string> {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : "";
  const invalid = () => usage("--secret must be a whsec_ secret (base64 after the prefix).");
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw invalid();
  await signWebhook({ id: "check", timestamp: 0, payload: "", secret }).catch(() => {
    throw invalid();
  });
  return secret;
}

function endpointOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {}
  return "<redacted-url>";
}

export const webhooksListen: Command = {
  name: "webhooks listen",
  summary: "Forward an endpoint's new events to a local URL, signed with a local secret.",
  options: {
    "forward-to": { type: "string", value: "URL", description: "Where to POST each event, e.g. http://localhost:3000/webhooks." },
    webhook: { type: "string", value: "ID", description: "The endpoint whose events to forward (asked for when there are several)." },
    secret: { type: "string", value: "WHSEC", description: "Sign with this secret, to keep it the same across runs (default: a new one)." },
    interval: { type: "string", value: "DURATION", description: "How often to check for deliveries (default 2s)." },
  },
  details:
    "Events are what the endpoint receives from now on: the CLI polls its deliveries and POSTs each payload to\n" +
    "--forward-to with the Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature), signed with\n" +
    "a local whsec_ secret it prints. Verify with that secret in development. Stop with Ctrl-C.",
  async run({ ctx, out, flags, values }) {
    const target = str(values, "forward-to");
    if (!target) throw usage("Missing --forward-to.", "For example: isent webhooks listen --forward-to http://localhost:3000/webhooks");
    if (/\p{Cc}/u.test(target)) {
      throw usage("--forward-to must be a valid URL.");
    }
    const rawTarget = target.replace(/^ +| +$/g, "");
    if (!rawTarget) {
      throw usage("--forward-to must be a valid URL.");
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      throw usage("--forward-to must be a valid URL.");
    }
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") throw usage("--forward-to must be an http or https URL.");
    const authorityMatch = /^https?:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(rawTarget);
    if (!authorityMatch || authorityMatch[1] === undefined) {
      throw usage("--forward-to must be a valid URL.");
    }
    const rawAuthority = authorityMatch[1];
    if (targetUrl.username || targetUrl.password || rawAuthority.includes("@")) {
      throw usage("--forward-to must not include URL credentials (username or password).");
    }
    if (targetUrl.hash || rawTarget.includes("#") || (rawTarget.includes("?") && !targetUrl.search)) {
      throw usage("--forward-to must not include a URL fragment or empty query delimiter.");
    }
    const hasSuppliedSecret = Object.hasOwn(values, "secret") && values.secret !== undefined;
    const suppliedSecret = str(values, "secret") ?? "";
    const secret = hasSuppliedSecret ? await checkSecret(suppliedSecret) : newSecret();
    const interval = duration(values, "interval", 2_000);

    const session = await requireSession(ctx, flags);
    const isent = apiClient(ctx, session.key);
    let webhook: Webhook | undefined;
    const chosen = str(values, "webhook");
    if (chosen) {
      webhook = await unwrap(isent.webhooks.get(chosen, { signal: ctx.signal }));
    } else {
      const endpoints = (await unwrap(isent.webhooks.list({ signal: ctx.signal }))).data;
      if (endpoints.length === 0)
        throw usage("No webhook endpoints to listen to.", "Add one: isent webhooks create --url <url> --event all");
      if (endpoints.length === 1) webhook = endpoints[0];
      else if (ctx.stdin.isTTY) {
        endpoints.forEach((w, i) => {
          out.note(`  ${i + 1}. ${w.id}  ${endpointOrigin(w.url)}`);
        });
        const answer = Number((await ctx.prompt("Which endpoint? ")).trim());
        webhook = endpoints[answer - 1];
        if (!webhook) throw usage("No such endpoint.");
      } else {
        throw usage(
          "There are several endpoints: pass --webhook <id>.",
          endpoints.map((w) => `${w.id} (${endpointOrigin(w.url)})`).join("; "),
        );
      }
    }
    const id = (webhook as Webhook).id;
    // A disabled endpoint gets no deliveries, so there would be nothing to forward: say so instead of waiting silently.
    if (webhook?.status === "disabled")
      out.warn(`${id} is disabled: it gets no new events, so nothing is forwarded until it is enabled again.`);

    // What exists now is the baseline: only deliveries created after it are forwarded.
    const baseline = await unwrap(isent.webhooks.deliveries.list(id, { limit: 100 }, { signal: ctx.signal }));

    const shownTarget = targetUrl.origin;
    const readyEvent = hasSuppliedSecret
      ? { event: "ready", webhookId: id, forwardTo: shownTarget }
      : { event: "ready", webhookId: id, forwardTo: shownTarget, secret };
    out.event(readyEvent, () => {
      out.line(`${out.c.green("✓")} Forwarding new events of ${out.c.bold(id)} to ${out.c.cyan(shownTarget)}`);
      if (!hasSuppliedSecret) {
        out.line(`  Signing secret: ${out.c.bold(secret)}`);
        out.line(out.c.dim("  Verify with this secret locally (it is not the endpoint's own). Ctrl-C to stop."));
      } else {
        out.line(out.c.dim("  Using the signing secret passed via --secret. Ctrl-C to stop."));
      }
    });

    const forward = async (delivery: WebhookDelivery) => {
      const body = JSON.stringify(delivery.payload);
      const timestamp = Math.floor(ctx.now() / 1000);
      const started = ctx.now();
      let status: number | null = null;
      let error: string | null = null;
      // AbortSignal.any needs Node 20; this runs on 18.
      const controller = new AbortController();
      let timedOut = false;
      let interrupted = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15_000);
      const stop = () => {
        interrupted = true;
        controller.abort();
      };
      ctx.signal.addEventListener("abort", stop, { once: true });
      try {
        const signature = await signWebhook({ id: delivery.eventId, timestamp, payload: body, secret });
        // A redirect is the answer: following it would send the signed event somewhere --forward-to does not name.
        const response = await ctx.fetch(targetUrl.href, {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "user-agent": `isent-cli/${VERSION} (webhooks listen)`,
            "webhook-id": delivery.eventId,
            "webhook-timestamp": String(timestamp),
            "webhook-signature": signature,
          },
          body,
          signal: controller.signal,
        });
        status = response.status;
        await response.body?.cancel().catch(() => {});
      } catch {
        error = interrupted || ctx.signal.aborted ? "interrupted" : timedOut ? "no answer within 15 s" : "request failed";
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", stop);
      }
      const ms = ctx.now() - started;
      out.event(
        {
          event: "forwarded",
          deliveryId: delivery.id,
          eventId: delivery.eventId,
          eventType: delivery.eventType,
          status,
          durationMs: ms,
          error,
        },
        () => {
          const clock = new Date(ctx.now()).toISOString().slice(11, 19);
          const result = status === null ? out.c.red(`failed: ${error}`) : status < 300 ? out.c.green(`${status}`) : out.c.red(`${status}`);
          out.line(`${out.c.dim(clock)}  ${delivery.eventType.padEnd(22)}  ${delivery.eventId}  → ${result} ${out.c.dim(`(${ms} ms)`)}`);
        },
      );
    };

    await follow({
      ctx,
      out,
      interval,
      baseline: baseline.data,
      page: (after, signal) => isent.webhooks.deliveries.list(id, { limit: 100, after }, { signal }),
      onNew: forward,
    });
    if (ctx.signal.aborted && !out.json) out.note("Stopped.");
  },
};
