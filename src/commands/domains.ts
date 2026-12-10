import type { DnsRecord, Domain } from "@isent/isent";
import { arg, bool, type Command, confirm, str, YES } from "../command";
import { formatTime, type Output } from "../output";
import { apiClient, requireSession, unwrap } from "../session";

export function recordsTable(out: Output, records: readonly DnsRecord[]): void {
  out.table(
    records,
    [
      { header: "RECORD", value: (r) => r.record },
      { header: "TYPE", value: (r) => r.type },
      { header: "NAME", value: (r) => r.name },
      { header: "PRIORITY", value: (r) => r.priority },
      { header: "STATUS", value: (r) => r.status, paint: (t) => out.status(t) },
      { header: "VALUE", value: (r) => r.value },
    ],
    "No DNS records.",
  );
}

function showDomain(out: Output, domain: Domain): void {
  out.fields([
    ["ID", domain.id],
    ["Name", domain.name],
    ["Status", out.status(domain.status)],
    ["Region", domain.region],
    ["Sending", domain.sending ? "on" : "off"],
    ["Receiving", domain.receiving ? "on" : "off"],
    ["Verified", formatTime(domain.verifiedAt)],
    ["Last checked", formatTime(domain.lastCheckedAt)],
  ]);
  if (domain.records?.length) {
    out.line();
    recordsTable(out, domain.records);
    if (domain.status !== "verified") {
      out.note(out.c.dim(`Add these records at your DNS provider, then run: isent domains verify ${domain.id}`));
    }
  }
}

export const domainsAdd: Command = {
  name: "domains add",
  summary: "Add a domain to send from, and show the DNS records to create.",
  args: "<name>",
  options: {
    region: { type: "string", value: "REGION", description: "Where to send from (default us-east-1)." },
    "return-path": { type: "string", value: "SUBDOMAIN", description: "The bounce subdomain (default send)." },
    receiving: { type: "boolean", description: "Also receive email at this domain." },
  },
  async run({ ctx, out, flags, values, args }) {
    const session = await requireSession(ctx, flags);
    const domain = await unwrap(
      apiClient(ctx, session.key).domains.create(
        {
          name: arg(args, 0, "name"),
          ...(str(values, "region") && { region: str(values, "region") }),
          ...(str(values, "return-path") && { returnPath: str(values, "return-path") }),
          ...(bool(values, "receiving") && { receiving: true }),
        },
        { signal: ctx.signal },
      ),
    );
    out.result(domain, () => {
      out.line(`${out.c.green("✓")} Added ${out.c.bold(domain.name)} (${domain.id}).`);
      out.line();
      showDomain(out, domain);
    });
  },
};

export const domainsVerify: Command = {
  name: "domains verify",
  summary: "Check the domain's DNS records again.",
  args: "<id>",
  async run({ ctx, out, flags, args }) {
    const session = await requireSession(ctx, flags);
    const domain = await unwrap(apiClient(ctx, session.key).domains.verify(arg(args, 0, "id"), { signal: ctx.signal }));
    out.result(domain, () => showDomain(out, domain));
  },
};

export const domainsList: Command = {
  name: "domains list",
  summary: "List your domains.",
  async run({ ctx, out, flags }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(apiClient(ctx, session.key).domains.list({ signal: ctx.signal }));
    out.result(page, () =>
      out.table(
        page.data,
        [
          { header: "ID", value: (d) => d.id },
          { header: "NAME", value: (d) => d.name },
          { header: "STATUS", value: (d) => d.status, paint: (t) => out.status(t) },
          { header: "REGION", value: (d) => d.region },
          { header: "CREATED", value: (d) => formatTime(d.createdAt) },
        ],
        "No domains yet. Add one: isent domains add <name>",
      ),
    );
  },
};

export const domainsGet: Command = {
  name: "domains get",
  summary: "Show a domain and its DNS records.",
  args: "<id>",
  async run({ ctx, out, flags, args }) {
    const session = await requireSession(ctx, flags);
    const domain = await unwrap(apiClient(ctx, session.key).domains.get(arg(args, 0, "id"), { signal: ctx.signal }));
    out.result(domain, () => showDomain(out, domain));
  },
};

export const domainsDelete: Command = {
  name: "domains delete",
  summary: "Delete a domain. Emails can no longer be sent from it.",
  args: "<id>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Delete the domain ${id}? Email from it stops at once.`);
    const deleted = await unwrap(apiClient(ctx, session.key).domains.remove(id, { signal: ctx.signal }));
    out.result(deleted, () => out.line(`${out.c.green("✓")} Deleted ${out.c.bold(deleted.id)}.`));
  },
};
