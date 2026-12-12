import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Context } from "./context";
import { VERSION } from "./version";
import { workspaceSession } from "./workspace-auth";

export interface WorkspaceConnectionOptions {
  readOnly?: boolean;
  allowDestructive?: boolean;
}

export async function connectWorkspaceClient(ctx: Context, profile: string, options: WorkspaceConnectionOptions = {}): Promise<Client> {
  let session = await workspaceSession(ctx, profile);
  const endpoint = new URL("/mcp", session.origin);
  if (options.allowDestructive) endpoint.searchParams.set("allow_destructive", "1");
  if (options.readOnly) endpoint.searchParams.set("read_only", "1");
  const client = new Client({ name: "isent-cli", version: VERSION });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000), ...(init?.signal ? [init.signal] : [])]);
      const send = () => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${session.accessToken}`);
        return ctx.fetch(url, { ...init, redirect: "error", headers, signal });
      };
      const response = await send();
      if (response.status !== 401) return response;
      await response.body?.cancel();
      session = await workspaceSession(ctx, profile, session.accessToken);
      return send();
    },
  });
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function listWorkspaceTools(client: Client) {
  const initial = await client.listTools();
  const tools = [...initial.tools];
  let cursor = initial.nextCursor;
  while (cursor !== undefined) {
    const page = await client.listTools({ cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  }
  return tools;
}
