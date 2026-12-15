import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { arg, type Command, int, PAGE, str } from "../command";
import { CliError, usage } from "../errors";
import { formatTime } from "../output";
import { apiClient, requireSession, unwrap } from "../session";
import { morePages } from "./emails";

export const receivedEmailsList: Command = {
  name: "received-emails list",
  summary: "List received emails, newest first (one page).",
  details: "Use a live full-access key. Combine filters to narrow results.",
  options: {
    ...PAGE,
    recipient: { type: "string", value: "ADDRESS", description: "Match the exact envelope recipient." },
    "domain-id": { type: "string", value: "ID", description: "Only emails received by this domain." },
    query: { type: "string", value: "TEXT", description: "Search the sender, subject or plain-text body." },
  },
  async run({ ctx, out, flags, values }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(
      apiClient(ctx, session.key).receivedEmails.list(
        {
          limit: int(values, "limit", { min: 1, max: 100 }),
          after: str(values, "after"),
          recipient: str(values, "recipient"),
          domainId: str(values, "domain-id"),
          query: str(values, "query"),
        },
        { signal: ctx.signal },
      ),
    );
    out.result(page, () => {
      out.table(
        page.data,
        [
          { header: "ID", value: (e) => e.id },
          { header: "RECEIVED", value: (e) => formatTime(e.receivedAt) },
          { header: "FROM", value: (e) => e.from },
          { header: "TO", value: (e) => e.envelopeRecipient ?? e.to },
          { header: "SUBJECT", value: (e) => e.subject },
        ],
        "No received emails.",
      );
      const lastId = page.data.at(-1)?.id;
      if (page.hasMore && lastId && (values.query || values.recipient || values["domain-id"])) {
        out.note(out.c.dim(`More: repeat these filters with --after ${lastId}`));
      } else {
        morePages(out, "isent received-emails list", page.hasMore, lastId);
      }
    });
  },
};

export const receivedEmailsGet: Command = {
  name: "received-emails get",
  summary: "Show a received email and its attachment IDs.",
  args: "<id>",
  details: "Use a live full-access key. Pass --json for all fields, including HTML and headers.",
  async run({ ctx, out, flags, args }) {
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    const email = await unwrap(apiClient(ctx, session.key).receivedEmails.get(id, { signal: ctx.signal }));
    out.result(email, () => {
      out.fields([
        ["ID", email.id],
        ["From", email.from],
        ["To", email.to],
        ["Recipient", email.envelopeRecipient],
        ["Subject", email.subject],
        ["Received", formatTime(email.receivedAt)],
        ...(email.error ? ([["Error", email.error]] as const) : []),
      ]);
      if (email.text || email.html) {
        out.line();
        out.line(email.text || "HTML message. Use --json to view the HTML.");
      }
      if (email.attachments.length) {
        out.line();
        out.table(email.attachments, [
          { header: "ATTACHMENT ID", value: (a) => (a.available && a.id ? a.id : "unavailable") },
          { header: "FILENAME", value: (a) => a.filename },
          { header: "TYPE", value: (a) => a.contentType },
          { header: "BYTES", value: (a) => a.size },
        ]);
      }
    });
  },
};

export const receivedEmailsDownload: Command = {
  name: "received-emails download",
  summary: "Save an attachment to a new file.",
  args: "<id> <attachment-id>",
  options: {
    output: { type: "string", short: "o", value: "FILE", description: "Required. Write to this new file." },
  },
  details: "Use a live full-access key. Find attachment IDs with `isent received-emails get <id>`. Existing files are never overwritten.",
  async run({ ctx, out, flags, args, values }) {
    const id = arg(args, 0, "id");
    const attachmentId = arg(args, 1, "attachment-id");
    const output = str(values, "output");
    if (!output?.trim() || output === "-") throw usage("Pass --output FILE to save the attachment.");
    const session = await requireSession(ctx, flags);
    const bytes = await unwrap(apiClient(ctx, session.key).receivedEmails.attachments.download(id, attachmentId, { signal: ctx.signal }));
    try {
      await writeFile(resolve(ctx.cwd, output), bytes, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new CliError(`${output} already exists. Choose a new file with --output.`, { name: "file_exists" });
      throw error;
    }
    out.result({ id, attachmentId, output, size: bytes.byteLength }, () => out.line(`Saved ${bytes.byteLength} bytes to ${output}.`));
  },
};
