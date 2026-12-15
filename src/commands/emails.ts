import type { Email } from "@isent/isent";
import { arg, type Command, confirm, duration, int, PAGE, str, YES } from "../command";
import { follow } from "../follow";
import { formatTime, type Output } from "../output";
import { apiClient, requireSession, unwrap } from "../session";

export function emailTable(out: Output, emails: readonly Email[]): void {
  out.table(
    emails,
    [
      { header: "ID", value: (e) => e.id },
      { header: "STATUS", value: (e) => e.status, paint: (t) => out.status(t) },
      { header: "CREATED", value: (e) => formatTime(e.createdAt) },
      { header: "TO", value: (e) => e.to },
      { header: "SUBJECT", value: (e) => e.subject },
    ],
    "No emails yet.",
  );
}

export function morePages(out: Output, command: string, hasMore: boolean, lastId: string | undefined): void {
  if (hasMore && lastId) out.note(out.c.dim(`More: ${command} --after ${lastId}`));
}

export const emailsList: Command = {
  name: "emails list",
  summary: "List sent emails, newest first (one page).",
  options: PAGE,
  async run({ ctx, out, flags, values }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(
      apiClient(ctx, session.key).emails.list(
        { limit: int(values, "limit", { min: 1, max: 100 }), after: str(values, "after") },
        { signal: ctx.signal },
      ),
    );
    out.result(page, () => {
      emailTable(out, page.data);
      morePages(out, "isent emails list", page.hasMore, page.data.at(-1)?.id);
    });
  },
};

export const emailsGet: Command = {
  name: "emails get",
  summary: "Show an email with its delivery events.",
  args: "<id>",
  async run({ ctx, out, flags, args }) {
    const session = await requireSession(ctx, flags);
    const email = await unwrap(apiClient(ctx, session.key).emails.get(arg(args, 0, "id"), { signal: ctx.signal }));
    out.result(email, () => {
      out.fields([
        ["ID", email.id],
        ["Status", out.status(email.status)],
        ["From", email.from],
        ["To", email.to],
        ...(email.cc.length ? ([["Cc", email.cc]] as const) : []),
        ...(email.bcc.length ? ([["Bcc", email.bcc]] as const) : []),
        ["Subject", email.subject],
        ["Created", formatTime(email.createdAt)],
        ...(email.scheduledAt ? ([["Scheduled", formatTime(email.scheduledAt)]] as const) : []),
        ["Sent", formatTime(email.sentAt)],
        ...(email.error ? ([["Error", out.c.red(email.error)]] as const) : []),
        ...(email.attachments.length
          ? ([
              ["Attachments", email.attachments.map((a) => `${a.filename} (${a.size} B)${a.contentId ? ` cid:${a.contentId}` : ""}`)],
            ] as const)
          : []),
        ...(email.tags.length ? ([["Tags", email.tags.map((t) => `${t.name}=${t.value}`)]] as const) : []),
      ]);
      out.line();
      out.table(
        email.events,
        [
          { header: "EVENT", value: (e) => e.type, paint: (t) => out.status(t) },
          { header: "AT", value: (e) => formatTime(e.occurredAt) },
          { header: "DETAILS", value: (e) => (Object.keys(e.data).length ? e.data : "") },
        ],
        "No delivery events yet.",
      );
    });
  },
};

export const emailsCancel: Command = {
  name: "emails cancel",
  summary: "Cancel a scheduled email.",
  args: "<id>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Cancel the scheduled email ${id}?`);
    const email = await unwrap(apiClient(ctx, session.key).emails.cancel(id, { signal: ctx.signal }));
    out.result(email, () => out.line(`${out.c.green("✓")} Canceled ${out.c.bold(email.id)}.`));
  },
};

export const logsTail: Command = {
  name: "logs tail",
  summary: "Follow sent emails: new ones and status changes, as they happen.",
  options: {
    lines: { type: "string", short: "n", value: "N", description: "Show the last N emails first (default 10, 0 for none)." },
    interval: { type: "string", value: "DURATION", description: "How often to check (default 2s)." },
  },
  details: "Polls the list of emails. Stop with Ctrl-C. With --json, one JSON object per line.",
  async run({ ctx, out, flags, values }) {
    const session = await requireSession(ctx, flags);
    const isent = apiClient(ctx, session.key);
    const lines = int(values, "lines", { min: 0, max: 100 }) ?? 10;
    const interval = duration(values, "interval", 2_000);
    const clock = (iso: string) => /T(\d{2}:\d{2}:\d{2})/.exec(iso)?.[1] ?? iso;
    const show = (email: Email, previous?: string) =>
      out.event({ event: previous ? "status_changed" : "email", previousStatus: previous ?? null, email }, () => {
        const status = previous ? `${previous} → ${out.status(email.status)}` : out.status(email.status.padEnd(16));
        const what = previous ? "" : `  ${email.to.join(", ")}  ${out.c.dim(email.subject)}`;
        out.line(`${out.c.dim(clock(new Date(ctx.now()).toISOString()))}  ${email.id}  ${status}${what}`);
      });

    const first = await unwrap(isent.emails.list({ limit: Math.max(lines, 20) }, { signal: ctx.signal }));
    for (const email of first.data.slice(0, lines).reverse()) show(email);
    if (!out.json) out.note(out.c.dim("Waiting for emails… (Ctrl-C to stop)"));

    // Every email new since the first page, oldest first, however many arrive between polls; and a status change
    // in any email a poll reads again.
    const statuses = new Map(first.data.map((email) => [email.id, email.status]));
    const report = (email: Email) => {
      const previous = statuses.get(email.id);
      statuses.set(email.id, email.status);
      if (previous === undefined) show(email);
      else if (previous !== email.status) show(email, previous);
    };
    await follow({
      ctx,
      out,
      interval,
      baseline: first.data,
      page: (after, signal) => isent.emails.list({ limit: 100, after }, { signal }),
      onNew: report,
      onSeen: report,
    });
  },
};
