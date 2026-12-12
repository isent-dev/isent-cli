import type { Client } from "@modelcontextprotocol/client";
import { arg, bool, type Command, type CommandInput, confirm, str, YES } from "../command";
import { loadConfig, profileName } from "../config";
import { CliError, usage } from "../errors";
import { terminalJson } from "../output";
import { loginWorkspace, logoutWorkspace } from "../workspace-auth";
import { connectWorkspaceClient, listWorkspaceTools } from "../workspace-client";

const currentProfile = async (input: CommandInput) => profileName(input.ctx, await loadConfig(input.ctx), input.flags.profile);
const readOnlyOption = { "read-only": { type: "boolean", description: "Expose only workspace tools that read data." } } as const;

async function withWorkspace<T>(input: CommandInput, run: (client: Client) => Promise<T>): Promise<T> {
  const profile = await currentProfile(input);
  const client = await connectWorkspaceClient(input.ctx, profile, {
    allowDestructive: true,
    readOnly: bool(input.values, "read-only"),
  });
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

export const workspaceLogin: Command = {
  name: "workspace login",
  summary: "Connect a workspace in your browser to manage its inboxes, audience, templates and broadcasts.",
  options: { "no-browser": { type: "boolean", description: "Print the sign-in URL instead of opening it." } },
  async run(input) {
    const profile = await currentProfile(input);
    await loginWorkspace(
      input.ctx,
      profile,
      (url) => input.out.note(`Open this URL to approve workspace access:\n${url}`),
      bool(input.values, "no-browser"),
    );
    input.out.result({ profile, connected: true }, () => input.out.line(`Workspace connected for profile ${profile}.`));
  },
};

export const workspaceLogout: Command = {
  name: "workspace logout",
  summary: "Revoke and remove this profile's workspace connection.",
  async run(input) {
    const profile = await currentProfile(input);
    await logoutWorkspace(input.ctx, profile);
    input.out.result({ profile, connected: false }, () => input.out.line(`Workspace disconnected for profile ${profile}.`));
  },
};

export const workspaceTools: Command = {
  name: "workspace tools",
  args: "[tool]",
  summary: "List workspace tools or show a tool's accepted arguments.",
  options: readOnlyOption,
  async run(input) {
    const name = input.args[0];
    await withWorkspace(input, async (client) => {
      const tools = await listWorkspaceTools(client);
      if (name) {
        const tool = tools.find((item) => item.name === name);
        if (!tool) throw usage(`Workspace tool ${name} is unavailable to this connection.`);
        input.out.result(tool, () => input.out.line(terminalJson(tool, 2)));
        return;
      }
      input.out.result(tools, () => {
        for (const tool of tools) input.out.line(`${tool.name}  ${tool.title ?? ""}`);
      });
    });
  },
};

export const workspaceCall: Command = {
  name: "workspace call",
  args: "<tool>",
  summary: "Run a workspace tool with a JSON object.",
  options: {
    input: { type: "string", value: "JSON", description: "Tool arguments as JSON. Use '-' to read stdin. Default: {}." },
    ...readOnlyOption,
    ...YES,
  },
  async run(input) {
    const name = arg(input.args, 0, "tool");
    const argument = str(input.values, "input");
    let payload: unknown;
    try {
      payload = JSON.parse(argument === "-" ? await input.ctx.stdin.readAll() : (argument ?? "{}"));
    } catch {
      throw usage("Tool arguments must be valid JSON.");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw usage("Tool arguments must be a JSON object.");
    const args = payload as Record<string, unknown>;
    await withWorkspace(input, async (client) => {
      const tool = (await listWorkspaceTools(client)).find((item) => item.name === name);
      if (!tool) throw usage(`Workspace tool ${name} is unavailable to this connection.`);
      if (tool.annotations?.readOnlyHint !== true && tool.annotations?.destructiveHint !== false) {
        await confirm(input, `Run destructive workspace operation ${name}?`);
      }
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) {
        const message = result.content.find((item) => item.type === "text");
        throw new CliError(message?.type === "text" ? message.text : "Workspace tool failed.");
      }
      const data = result.structuredContent ?? result.content;
      input.out.result(data, () => input.out.line(terminalJson(data, 2)));
    });
  },
};
