import { arg, type Command, confirm, str, YES } from "../command";
import { usage } from "../errors";
import { formatTime } from "../output";
import { apiClient, requireSession, unwrap } from "../session";

export const keysList: Command = {
  name: "keys list",
  summary: "List API keys (tokens are never shown again).",
  async run({ ctx, out, flags }) {
    const session = await requireSession(ctx, flags);
    const page = await unwrap(apiClient(ctx, session.key).apiKeys.list({ signal: ctx.signal }));
    out.result(page, () =>
      out.table(page.data, [
        { header: "ID", value: (k) => k.id },
        { header: "NAME", value: (k) => k.name },
        { header: "KEY", value: (k) => `${k.tokenPrefix}…` },
        { header: "PERMISSION", value: (k) => k.permission },
        { header: "DOMAIN", value: (k) => k.domainId },
        { header: "LAST USED", value: (k) => formatTime(k.lastUsedAt) },
        { header: "CREATED", value: (k) => formatTime(k.createdAt) },
      ]),
    );
  },
};

export const keysCreate: Command = {
  name: "keys create",
  summary: "Create an API key. Its token is shown once.",
  args: "[name]",
  options: {
    name: { type: "string", value: "NAME", description: "What the key is for." },
    permission: { type: "string", value: "PERMISSION", description: "full_access (default) or sending_access." },
    domain: { type: "string", value: "ID", description: "With sending_access: only send from this domain." },
    mode: { type: "string", value: "MODE", description: "live (default) or test." },
  },
  async run({ ctx, out, flags, values, args }) {
    const name = str(values, "name") ?? args[0];
    if (!name) throw usage("Missing the key's name: isent keys create <name>.");
    const permission = str(values, "permission");
    if (permission && permission !== "full_access" && permission !== "sending_access")
      throw usage("--permission is full_access or sending_access.");
    const mode = str(values, "mode");
    if (mode && mode !== "live" && mode !== "test") throw usage("--mode is live or test.");
    const session = await requireSession(ctx, flags);
    const key = await unwrap(
      apiClient(ctx, session.key).apiKeys.create(
        {
          name,
          ...(permission && { permission: permission as "full_access" | "sending_access" }),
          ...(str(values, "domain") && { domainId: str(values, "domain") }),
          ...(mode && { mode: mode as "live" | "test" }),
        },
        { signal: ctx.signal },
      ),
    );
    // The SDK serializes the token as "[redacted]"; a plain copy prints it, which is what this command is for.
    out.result({ ...key }, () => {
      out.line(`${out.c.green("✓")} Created ${out.c.bold(key.name)} (${key.id}, ${key.permission}).`);
      out.line();
      out.line(key.token);
      out.line();
      out.note(out.c.yellow("Copy the key now: it is not shown again."));
    });
  },
};

export const keysDelete: Command = {
  name: "keys delete",
  summary: "Revoke an API key. Anything using it stops working.",
  args: "<id>",
  options: YES,
  async run(input) {
    const { ctx, out, flags, args } = input;
    const id = arg(args, 0, "id");
    const session = await requireSession(ctx, flags);
    await confirm(input, `Revoke the API key ${id}? Anything using it stops working at once.`);
    const deleted = await unwrap(apiClient(ctx, session.key).apiKeys.remove(id, { signal: ctx.signal }));
    out.result(deleted, () => out.line(`${out.c.green("✓")} Revoked ${out.c.bold(deleted.id)}.`));
  },
};
