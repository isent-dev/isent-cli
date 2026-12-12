/**
 * isent-cli as a library: `run(argv, context)` runs one command line and resolves to its exit code.
 *
 *   import { nodeContext, run } from "isent-cli";
 *   process.exitCode = await run(["emails", "list", "--json"], nodeContext());
 */
export type { Command, CommandInput } from "./command";
export { type Context, type ExecOptions, type ExecResult, nodeContext, type OutputStream } from "./context";
export { CliError, EXIT, type ExitCode } from "./errors";
export { COMMANDS, run } from "./run";
export { VERSION } from "./version";
export { connectWorkspaceClient, listWorkspaceTools, type WorkspaceConnectionOptions } from "./workspace-client";
