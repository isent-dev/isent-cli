import type { ContactPropertyValue } from "@isent/isent";
import { arg, bool, type Command, confirm, int, list, PAGE, pairs, str, YES } from "../command";
import { usage } from "../errors";
import { formatTime } from "../output";
import { apiClient, requireSession, unwrap } from "../session";
import { morePages } from "./emails";

export const eventsSend: Command = {
  name: "events send",
  summary: "Send an event to matching automations.",
  args: "<event>",
  options: {
    email: { type: "string", value: "ADDRESS", description: "The contact's email. A new address creates a contact." },
    "contact-id": { type: "string", value: "ID", description: "The contact's id instead of --email." },
    payload: { type: "string", value: "JSON", description: "Event data as a JSON object." },
    "idempotency-key": { type: "string", value: "KEY", description: "Reuse the same key when retrying an event." },
  },
  async run({ args, values, ctx, flags, out }) {
    const event = arg(args, 0, "event");
    const email = str(values, "email")?.trim();
    const contactId = str(values, "contact-id")?.trim();
    if (Boolean(email) === Boolean(contactId)) throw usage("Give either --email or --contact-id.");
    const raw = str(values, "payload");
    let payload: Record<string, unknown> | undefined;
    if (raw !== undefined) {
      try {
        payload = JSON.parse(raw);
      } catch {
        throw usage("Pass a JSON object to --payload.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw usage("Pass a JSON object to --payload.");
    }
    const session = await requireSession(ctx, flags);
    const idempotencyKey = str(values, "idempotency-key");
    const accepted = await unwrap(
      apiClient(ctx, session.key).events.send(
        { event, ...(email ? { email } : { contactId }), ...(payload && { payload }) },
        { signal: ctx.signal, ...(idempotencyKey && { idempotencyKey }) },
      ),
    );
    out.result(accepted, () => {
      out.fields([
        ["Event", accepted.event],
        ["Contact", accepted.contactId],
      ]);
      out.table(
        accepted.runs,
        [
          { header: "RUN", value: (run) => run.id },
          { header: "AUTOMATION", value: (run) => run.automationId },
          { header: "STATUS", value: (run) => run.status },
        ],
        "No matching runs.",
      );
      if ("limitReached" in accepted && accepted.limitReached) out.warn("The monthly allowance blocked additional matching runs.");
    });
  },
};

export const templatesList: Command = {
  name: "templates list",
  summary: "List templates.",
  async run({ ctx, out, flags }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(apiClient(ctx, session.key).templates.list({ signal: ctx.signal }));
    out.result(page, () =>
      out.table(page.data, [
        { header: "ID", value: (t) => t.id },
        { header: "ALIAS", value: (t) => t.alias },
        { header: "NAME", value: (t) => t.name },
        { header: "STATUS", value: (t) => t.status, paint: (s) => out.status(s) },
        { header: "VERSION", value: (t) => t.publishedVersion },
        { header: "UPDATED", value: (t) => formatTime(t.updatedAt) },
      ]),
    );
  },
};

export const templatesGet: Command = {
  name: "templates get",
  summary: "Show a template (by id or alias) and its variables.",
  args: "<id>",
  async run({ ctx, out, flags, args }) {
    const session = await requireSession(ctx, flags);
    const template = await unwrap(apiClient(ctx, session.key).templates.get(arg(args, 0, "id"), { signal: ctx.signal }));
    out.result(template, () => {
      out.fields([
        ["ID", template.id],
        ["Alias", template.alias],
        ["Name", template.name],
        ["Status", out.status(template.status)],
        ["Version", template.publishedVersion],
        ["Subject", template.subject],
        ["From", template.from],
        ["Updated", formatTime(template.updatedAt)],
      ]);
      out.line();
      out.table(
        template.variables,
        [
          { header: "VARIABLE", value: (v) => v.key },
          { header: "TYPE", value: (v) => v.type },
          { header: "FALLBACK", value: (v) => v.fallback },
        ],
        "No variables.",
      );
    });
  },
};

export const contactsList: Command = {
  name: "contacts list",
  summary: "List contacts, newest first (one page).",
  options: {
    search: { type: "string", value: "TEXT", description: "Match email, first name or last name." },
    segment: { type: "string", value: "ID", description: "Only contacts in this segment." },
    ...PAGE,
  },
  async run({ ctx, out, flags, values }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(
      apiClient(ctx, session.key).contacts.list(
        {
          search: str(values, "search"),
          segmentId: str(values, "segment"),
          limit: int(values, "limit", { min: 1, max: 100 }),
          after: str(values, "after"),
        },
        { signal: ctx.signal },
      ),
    );
    out.result(page, () => {
      out.table(
        page.data,
        [
          { header: "ID", value: (c) => c.id },
          { header: "EMAIL", value: (c) => c.email },
          { header: "NAME", value: (c) => [c.firstName, c.lastName].filter(Boolean).join(" ") },
          { header: "SUBSCRIBED", value: (c) => (c.unsubscribed ? "no" : "yes") },
          { header: "CREATED", value: (c) => formatTime(c.createdAt) },
        ],
        "No contacts yet.",
      );
      morePages(out, "isent contacts list", page.hasMore, page.data.at(-1)?.id);
    });
  },
};

export const contactsGet: Command = {
  name: "contacts get",
  summary: "Show a contact, by id or email.",
  args: "<id|email>",
  async run({ ctx, out, flags, args }) {
    const session = await requireSession(ctx, flags);
    const contact = await unwrap(apiClient(ctx, session.key).contacts.get(arg(args, 0, "id|email"), { signal: ctx.signal }));
    out.result(contact, () =>
      out.fields([
        ["ID", contact.id],
        ["Email", contact.email],
        ["First name", contact.firstName],
        ["Last name", contact.lastName],
        ["Subscribed", contact.unsubscribed ? "no (unsubscribed from every broadcast)" : "yes"],
        ...Object.entries(contact.properties).map(([key, value]) => [`  ${key}`, value] as const),
        ["Created", formatTime(contact.createdAt)],
        ["Updated", formatTime(contact.updatedAt)],
      ]),
    );
  },
};

/** `key=value` properties: numbers, true/false and null are typed, the rest stays text. */
function properties(raw: Record<string, string>): Record<string, ContactPropertyValue> {
  const out: Record<string, ContactPropertyValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] =
      value === "true"
        ? true
        : value === "false"
          ? false
          : value === "null"
            ? null
            : value !== "" && Number.isFinite(Number(value))
              ? Number(value)
              : value;
  }
  return out;
}

export const contactsCreate: Command = {
  name: "contacts create",
  summary: "Add a contact.",
  args: "[email]",
  options: {
    email: { type: "string", value: "ADDRESS", description: "The contact's address." },
    "first-name": { type: "string", value: "NAME", description: "First name." },
    "last-name": { type: "string", value: "NAME", description: "Last name." },
    unsubscribed: { type: "boolean", description: "Add as unsubscribed from every broadcast." },
    property: { type: "string", multiple: true, value: "KEY=VALUE", description: "A custom property (repeatable)." },
    segment: { type: "string", multiple: true, value: "ID", description: "Add to this segment (repeatable)." },
  },
  async run({ ctx, out, flags, values, args }) {
    const email = str(values, "email") ?? args[0];
    if (!email) throw usage("Missing the email address: isent contacts create <email>.");
    const props = properties(pairs(values, "property"));
    const segments = list(values, "segment");
    const session = await requireSession(ctx, flags);
    const contact = await unwrap(
      apiClient(ctx, session.key).contacts.create(
        {
          email,
          ...(str(values, "first-name") && { firstName: str(values, "first-name") }),
          ...(str(values, "last-name") && { lastName: str(values, "last-name") }),
          ...(bool(values, "unsubscribed") && { unsubscribed: true }),
          ...(Object.keys(props).length && { properties: props }),
          ...(segments.length && { segmentIds: segments }),
        },
        { signal: ctx.signal },
      ),
    );
    out.result(contact, () => out.line(`${out.c.green("✓")} Added ${out.c.bold(contact.email)} (${contact.id}).`));
  },
};

export const contactsDelete: Command = {
  name: "contacts delete",
  summary: "Delete a contact, by id or email.",
  args: "<id|email>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id|email");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Delete the contact ${id}?`);
    const deleted = await unwrap(apiClient(ctx, session.key).contacts.remove(id, { signal: ctx.signal }));
    out.result(deleted, () => out.line(`${out.c.green("✓")} Deleted ${out.c.bold(deleted.id)}.`));
  },
};
