import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Attachment, SendEmailParams } from "@isent/isent";
import { addresses, type Command, type CommandInput, type OptionSpec, pairs, str } from "../command";
import { usage } from "../errors";
import { apiClient, requireSession, unwrap } from "../session";

async function readSource(input: CommandInput, flag: string, fileFlag: string, stdin: { used: boolean }): Promise<string | undefined> {
  const inline = str(input.values, flag);
  const file = str(input.values, fileFlag);
  if (inline !== undefined && file !== undefined) throw usage(`Give --${flag} or --${fileFlag}, not both.`);
  const fromStdin = inline === "-" || file === "-";
  if (fromStdin) {
    if (stdin.used) throw usage("Only one of --html and --text can read stdin (-).");
    stdin.used = true;
    return input.ctx.stdin.readAll();
  }
  if (file !== undefined) {
    try {
      return await readFile(resolve(input.ctx.cwd, file), "utf8");
    } catch {
      throw usage(`Cannot read ${file}.`);
    }
  }
  return inline;
}

/** Every value of a repeatable flag, as given (no comma splitting: paths and headers may contain commas). */
function repeated(input: CommandInput, name: string): string[] {
  const value = input.values[name];
  return Array.isArray(value) ? (value as string[]) : [];
}

function headers(input: CommandInput): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const raw of repeated(input, "header")) {
    const at = raw.indexOf(":");
    if (at <= 0) throw usage(`--header takes "Name: value", got "${raw}".`);
    out[raw.slice(0, at).trim()] = raw.slice(at + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

const messageOptions = {
  to: { type: "string", multiple: true, value: "ADDRESS", description: "Recipient; repeat or separate with commas (up to 50)." },
  subject: { type: "string", value: "TEXT", description: "Subject line." },
  text: { type: "string", value: "TEXT", description: "Plain-text body; - reads stdin." },
  html: { type: "string", value: "HTML", description: "HTML body; - reads stdin." },
  "text-file": { type: "string", value: "PATH", description: "Read the plain-text body from a file." },
  "html-file": { type: "string", value: "PATH", description: "Read the HTML body from a file." },
  var: { type: "string", multiple: true, value: "NAME=VALUE", description: "Template variable (repeatable)." },
} satisfies Record<string, OptionSpec>;

export const send: Command = {
  name: "send",
  summary: "Send an email.",
  options: {
    from: { type: "string", value: "ADDRESS", description: '"Name <you@your-domain>"; the domain must be verified.' },
    ...messageOptions,
    cc: { type: "string", multiple: true, value: "ADDRESS", description: "Cc recipients; repeat or separate with commas." },
    bcc: { type: "string", multiple: true, value: "ADDRESS", description: "Bcc recipients; repeat or separate with commas." },
    "reply-to": { type: "string", multiple: true, value: "ADDRESS", description: "Reply-To addresses; repeat or separate with commas." },
    attach: { type: "string", multiple: true, value: "PATH", description: "Attach a file (repeatable; 3 MB in total)." },
    inline: { type: "string", multiple: true, value: "ID=PATH", description: "Attach a file for HTML cid:ID references (repeatable)." },
    "scheduled-at": { type: "string", value: "WHEN", description: 'Send later: ISO 8601 or "in 1 hour" (up to 30 days).' },
    "idempotency-key": { type: "string", value: "KEY", description: "Send at most once per key (24 hours)." },
    tag: { type: "string", multiple: true, value: "NAME=VALUE", description: "Tag the email (repeatable)." },
    header: { type: "string", multiple: true, value: "NAME: VALUE", description: "Extra MIME header (repeatable)." },
    template: { type: "string", value: "ID", description: "Send a published template (id or alias) instead of a body." },
  },
  details:
    "Examples:\n" +
    '  isent send --from "Acme <hello@mail.acme.com>" --to amira@example.com --subject Hi --text "Hello"\n' +
    "  cat welcome.html | isent send --from hello@mail.acme.com --to amira@example.com --subject Welcome --html -\n" +
    "  isent send --to amira@example.com --template welcome --var name=Amira",
  async run(input) {
    const { ctx, out, values } = input;
    const to = addresses(values, "to");
    if (to.length === 0) throw usage("Missing --to.");
    const stdin = { used: false };
    const html = await readSource(input, "html", "html-file", stdin);
    const text = await readSource(input, "text", "text-file", stdin);
    const template = str(values, "template");
    const from = str(values, "from");
    const subject = str(values, "subject");
    if (!template) {
      const missing = [!from && "--from", !subject && "--subject", html === undefined && text === undefined && "--html or --text"].filter(
        Boolean,
      );
      if (missing.length) throw usage(`Missing ${missing.join(", ")}.`, "Or send a template with --template.");
    }
    const tags = Object.entries(pairs(values, "tag")).map(([name, value]) => ({ name, value }));
    const variables = pairs(values, "var");
    // The SDK reads each file when sending; a missing one fails as invalid_attachment before any request.
    const attachments: Attachment[] = repeated(input, "attach").map((path) => ({ path: resolve(ctx.cwd, path) }));
    const inlineIds = new Set<string>();
    for (const value of repeated(input, "inline")) {
      const split = value.indexOf("=");
      const contentId = value.slice(0, split);
      if (split <= 0 || split === value.length - 1 || contentId.length > 78 || !/^[A-Za-z0-9._+-]+(?:@[A-Za-z0-9.-]+)?$/.test(contentId)) {
        throw usage("Use --inline ID=PATH with a bare ID such as logo or logo@example.com.");
      }
      if (inlineIds.has(contentId)) throw usage("Each --inline attachment needs a unique ID.");
      inlineIds.add(contentId);
      attachments.push({ path: resolve(ctx.cwd, value.slice(split + 1)), contentId });
    }
    const extraHeaders = headers(input);
    const params: SendEmailParams = {
      to,
      ...(from && { from }),
      ...(subject !== undefined && { subject }),
      ...(html !== undefined && { html }),
      ...(text !== undefined && { text }),
      ...(addresses(values, "cc").length && { cc: addresses(values, "cc") }),
      ...(addresses(values, "bcc").length && { bcc: addresses(values, "bcc") }),
      ...(addresses(values, "reply-to").length && { replyTo: addresses(values, "reply-to") }),
      ...(tags.length && { tags }),
      ...(attachments.length && { attachments }),
      ...(extraHeaders && { headers: extraHeaders }),
      ...(str(values, "scheduled-at") && { scheduledAt: str(values, "scheduled-at") }),
      ...(template && { template: { id: template, ...(Object.keys(variables).length && { variables }) } }),
    };
    if (!template && Object.keys(variables).length) throw usage("--var needs --template.");

    const session = await requireSession(ctx, input.flags);
    const idempotencyKey = str(values, "idempotency-key");
    const sent = await unwrap(
      apiClient(ctx, session.key).emails.send(params, { signal: ctx.signal, ...(idempotencyKey && { idempotencyKey }) }),
    );
    out.result(sent, () => {
      const when = params.scheduledAt ? `Scheduled for ${params.scheduledAt}` : "Sent";
      out.line(`${out.c.green("✓")} ${when}: ${out.c.bold(sent.id)} to ${to.join(", ")}`);
    });
  },
};

const sandboxEvents = ["email.delivered", "email.bounced", "email.complained", "email.received"] as const;

export const emailsSimulate: Command = {
  name: "emails simulate",
  summary: "Preview an email and sample event in the sandbox without sending.",
  options: {
    from: { type: "string", value: "ADDRESS", description: "Sender address." },
    ...messageOptions,
    event: { type: "string", value: "TYPE", description: `One of ${sandboxEvents.join(", ")}.` },
  },
  details: "Use a test-mode key without a domain restriction. Pass --json for the entire preview and event payload.",
  async run(input) {
    const { ctx, flags, out, values } = input;
    const event = sandboxEvents.find((type) => type === str(values, "event"));
    if (!event) throw usage(`Pass --event with one of ${sandboxEvents.join(", ")}.`);
    const from = str(values, "from");
    const to = addresses(values, "to");
    const subject = str(values, "subject");
    if (!from || !to.length || !subject) throw usage("Pass --from, --to and --subject.");
    const stdin = { used: false };
    const html = await readSource(input, "html", "html-file", stdin);
    const text = await readSource(input, "text", "text-file", stdin);
    if (!html && !text) throw usage("Pass --text or --html.");
    const variables = pairs(values, "var");
    const session = await requireSession(ctx, flags);
    const simulated = await unwrap(
      apiClient(ctx, session.key).emails.simulate(
        { event, from, to, subject, html, text, ...(Object.keys(variables).length && { variables }) },
        { signal: ctx.signal },
      ),
    );
    out.result(simulated, () => {
      out.fields([
        ["Sandbox ID", simulated.id],
        ["Event", simulated.event.type],
        ["Subject", simulated.preview.subject],
      ]);
      if (simulated.preview.text) out.line(simulated.preview.text);
    });
  },
};
