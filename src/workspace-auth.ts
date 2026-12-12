import { createHash, randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { checkProfileName, configDir, hasPrivateFilePermissions, withConfigLock, writePrivateFile } from "./config";
import type { Context } from "./context";
import { openBrowser } from "./device";
import { CliError, EXIT } from "./errors";
import { appUrl } from "./urls";

interface WorkspaceSession {
  origin: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

const authError = (message: string) => new CliError(message, { exitCode: EXIT.auth, name: "workspace_auth" });
const filePath = (ctx: Context, profile: string) => join(configDir(ctx), `workspace-${checkProfileName(profile).toLowerCase()}.json`);
const originFor = (ctx: Context) => new URL(appUrl(ctx)).origin;
const resourceFor = (origin: string) => new URL("/mcp", origin).href;
const requestSignal = (ctx: Context) => AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]);

async function workspaceRequest(ctx: Context, origin: string, path: string, body: URLSearchParams | Record<string, unknown>) {
  const response = await ctx.fetch(new URL(path, origin), {
    method: "POST",
    redirect: "error",
    signal: requestSignal(ctx),
    headers: { "content-type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" },
    body: body instanceof URLSearchParams ? body.toString() : JSON.stringify(body),
  });
  if (!response.ok) throw authError(`Workspace sign-in failed (HTTP ${response.status}). Run isent workspace login again.`);
  return response;
}

async function exchange(ctx: Context, origin: string, clientId: string, fields: Record<string, string>): Promise<WorkspaceSession> {
  const response = await workspaceRequest(
    ctx,
    origin,
    "/api/oauth/token",
    new URLSearchParams({
      ...fields,
      resource: resourceFor(origin),
      client_id: clientId,
    }),
  );
  const result = (await response.json()) as Record<string, unknown>;
  if (
    typeof result.access_token !== "string" ||
    !/^is_oat_[A-Za-z0-9_-]+$/.test(result.access_token) ||
    typeof result.refresh_token !== "string" ||
    !/^is_ort_[A-Za-z0-9_-]+$/.test(result.refresh_token) ||
    typeof result.expires_in !== "number" ||
    !Number.isFinite(result.expires_in) ||
    result.expires_in < 1
  ) {
    throw authError("The workspace returned an invalid sign-in response.");
  }
  return {
    origin,
    clientId,
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    expiresAt: ctx.now() + result.expires_in * 1000,
  };
}

async function loadSession(ctx: Context, profile: string): Promise<WorkspaceSession | null> {
  const path = filePath(ctx, profile);
  const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return null;
  if (!(await hasPrivateFilePermissions(path))) throw authError("The saved workspace session file is accessible to another user.");
  let value: WorkspaceSession;
  try {
    value = JSON.parse(raw) as WorkspaceSession;
    if (
      !value ||
      typeof value.clientId !== "string" ||
      !/^is_oat_[A-Za-z0-9_-]+$/.test(value.accessToken) ||
      !/^is_ort_[A-Za-z0-9_-]+$/.test(value.refreshToken) ||
      !Number.isFinite(value.expiresAt)
    )
      throw new Error();
  } catch {
    throw authError("The saved workspace session is invalid. Run isent workspace login again.");
  }
  if (value.origin !== originFor(ctx))
    throw authError(`This profile belongs to ${value.origin}. Set ISENT_APP_URL to that workspace or use a different profile.`);
  return value;
}

const saveSession = (ctx: Context, profile: string, session: WorkspaceSession) =>
  writePrivateFile(filePath(ctx, profile), `${JSON.stringify(session)}\n`);

export async function loginWorkspace(ctx: Context, profile: string, announce: (url: string) => void, noBrowser: boolean): Promise<void> {
  const origin = originFor(ctx);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(5 * 60_000)]);
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = listener.address();
    if (!address || typeof address === "string") throw authError("Couldn't start the browser sign-in callback.");
    const redirectUri = `http://127.0.0.1:${address.port}/isent-oauth`;
    const registration = await workspaceRequest(ctx, origin, "/api/oauth/register", {
      client_name: "isent CLI",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    const { client_id: clientId } = (await registration.json()) as { client_id?: unknown };
    if (typeof clientId !== "string" || !clientId) throw authError("The workspace did not register the CLI.");

    const authorizeUrl = new URL("/api/oauth/authorize", origin);
    authorizeUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: resourceFor(origin),
      state,
    }).toString();

    let finish: (code: string | null) => void = () => {};
    const authorization = new Promise<string | null>((resolve) => {
      finish = resolve;
    });
    const abort = () => finish(null);
    signal.addEventListener("abort", abort, { once: true });
    listener.on("request", (request, response) => {
      // Only an exact path, state and issuer can complete the local callback.
      const expected = new URL(redirectUri);
      const url = new URL(request.url ?? "/", redirectUri);
      if (
        request.method !== "GET" ||
        request.headers.host !== expected.host ||
        url.pathname !== expected.pathname ||
        url.searchParams.get("state") !== state ||
        url.searchParams.get("iss") !== origin
      ) {
        response.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      response.end(code ? "Authorization received. Return to the terminal." : "Authorization was declined. Return to the terminal.");
      finish(code);
    });
    try {
      announce(authorizeUrl.href);
      if (!noBrowser) await openBrowser(ctx, authorizeUrl.href);
      if (signal.aborted) abort();
      const code = await authorization;
      if (ctx.signal.aborted) throw new CliError("Interrupted.", { exitCode: EXIT.interrupted });
      if (!code) throw authError("Workspace sign-in was declined or timed out.");
      const session = await exchange(ctx, origin, clientId, {
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      });
      await withConfigLock(ctx, () => saveSession(ctx, profile, session));
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
}

export async function workspaceSession(ctx: Context, profile: string, forceRefreshToken?: string): Promise<WorkspaceSession> {
  return withConfigLock(ctx, async () => {
    const current = await loadSession(ctx, profile);
    if (!current) throw authError("No workspace sign-in for this profile. Run isent workspace login.");
    if (current.expiresAt > ctx.now() + 15_000 && current.accessToken !== forceRefreshToken) return current;
    // Serialize refresh and persistence. Reusing a rotated refresh token revokes the entire family.
    const next = await exchange(ctx, current.origin, current.clientId, {
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
    });
    await saveSession(ctx, profile, next);
    return next;
  });
}

export async function logoutWorkspace(ctx: Context, profile: string): Promise<void> {
  await withConfigLock(ctx, async () => {
    const current = await loadSession(ctx, profile);
    if (!current) return;
    await workspaceRequest(
      ctx,
      current.origin,
      "/api/oauth/revoke",
      new URLSearchParams({
        client_id: current.clientId,
        token: current.refreshToken,
        token_type_hint: "refresh_token",
        resource: resourceFor(current.origin),
      }),
    );
    await unlink(filePath(ctx, profile));
  });
}
