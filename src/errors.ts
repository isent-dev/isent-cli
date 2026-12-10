import type { IsentError } from "@isent/isent";

/**
 * Exit codes, documented in the README:
 * - 0: done.
 * - 1: the API answered with an error, a check failed, or something unexpected happened.
 * - 2: the command line is wrong (unknown command or option, missing argument).
 * - 3: no API key, or the key is not valid or not allowed to do this; login was denied or expired.
 * - 4: the API could not be reached (network error or timeout).
 * - 130: interrupted (Ctrl-C).
 */
export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  auth: 3,
  network: 4,
  interrupted: 130,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export interface CliErrorInit {
  exitCode?: ExitCode;
  /** The API's error name (`invalid_api_key`) or the CLI's own (`usage`). */
  name?: string;
  statusCode?: number | null;
  requestId?: string | null;
  /** One line on what to do about it. */
  hint?: string;
}

/** A failure the CLI reports on stderr and exits with. */
export class CliError extends Error {
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly statusCode: number | null;
  readonly requestId: string | null;
  readonly hint: string | undefined;

  constructor(message: string, init: CliErrorInit = {}) {
    super(message);
    this.exitCode = init.exitCode ?? EXIT.failure;
    this.code = init.name ?? "error";
    this.statusCode = init.statusCode ?? null;
    this.requestId = init.requestId ?? null;
    this.hint = init.hint;
  }
}

export const usage = (message: string, hint?: string): CliError => new CliError(message, { exitCode: EXIT.usage, name: "usage", hint });

const AUTH = new Set(["missing_api_key", "invalid_api_key", "restricted_api_key"]);

const HINTS: Record<string, string> = {
  missing_api_key: "Run `isent login`, or set ISENT_API_KEY.",
  invalid_api_key: "The key was revoked or mistyped. Run `isent login` again.",
  restricted_api_key:
    "This needs a full_access key; a sending-only key can only send. Run `isent login --web` and choose Full access when you approve it, or pass a full_access key.",
  network_error: "Check your connection, or ISENT_BASE_URL if you set it. `isent doctor` checks the API.",
  timeout: "The API did not answer in time. Try again; `isent doctor` checks the API.",
  invalid_from_address: "Send from a verified domain: `isent domains list`.",
  rate_limit_exceeded: "Wait a moment and try again.",
};

/** An SDK error as a CLI error, with the exit code for its kind. */
export function fromIsentError(error: IsentError): CliError {
  const exitCode = AUTH.has(error.name)
    ? EXIT.auth
    : error.name === "network_error" || error.name === "timeout"
      ? EXIT.network
      : error.name === "aborted"
        ? EXIT.interrupted
        : EXIT.failure;
  return new CliError(error.message, {
    exitCode,
    name: error.name,
    statusCode: error.statusCode,
    requestId: error.requestId,
    hint: HINTS[error.name],
  });
}
