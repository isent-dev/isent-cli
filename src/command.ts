import type { Context } from "./context";
import { CliError, usage } from "./errors";
import type { Output } from "./output";
import type { GlobalFlags } from "./session";

export interface OptionSpec {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  /** The value's placeholder in help, e.g. `ID`. */
  value?: string;
  description: string;
}

export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

export interface CommandInput {
  ctx: Context;
  out: Output;
  flags: GlobalFlags;
  values: Values;
  /** Positional arguments after the command words. */
  args: string[];
}

export interface Command {
  /** The command words: `emails list`. */
  name: string;
  summary: string;
  /** Positionals, as shown in usage: `<id>`, `[name]`. */
  args?: string;
  options?: Record<string, OptionSpec>;
  /** More help text after the options. */
  details?: string;
  run(input: CommandInput): Promise<void>;
}

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  profile: { type: "string", value: "NAME", description: "Use this profile (default: the active one, or ISENT_PROFILE)." },
  json: { type: "boolean", description: "Print JSON (the default when stdout is not a terminal)." },
  "no-color": { type: "boolean", description: "No colours (also NO_COLOR)." },
  help: { type: "boolean", short: "h", description: "Show help." },
};

export const str = (values: Values, name: string): string | undefined => {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
};

export const list = (values: Values, name: string): string[] => {
  const value = values[name];
  if (!Array.isArray(value)) return typeof value === "string" ? [value] : [];
  // Repeat the flag or separate with commas: --event a --event b, --event a,b. Addresses use `addresses`.
  return (value as string[])
    .flatMap((item) => item.split(","))
    .map((item) => item.trim())
    .filter(Boolean);
};

/**
 * Splits an RFC 5322 address list on the commas between addresses: never inside a quoted name
 * (`"Doe, Jane" <jane@x.dev>`, with `\"` escapes), angle brackets or (comments, which nest). Entries are trimmed and
 * empty ones dropped. Throws on an unclosed quote, bracket or comment.
 */
export function splitAddresses(text: string): string[] {
  const entries: string[] = [];
  let current = "";
  let quoted = false;
  let angle = false;
  let comment = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if ((quoted || comment > 0) && char === "\\" && i + 1 < text.length) {
      current += char + text[++i];
      continue;
    }
    if (quoted) quoted = char !== '"';
    else if (comment > 0) comment += char === "(" ? 1 : char === ")" ? -1 : 0;
    else if (char === '"') quoted = true;
    else if (char === "(") comment = 1;
    else if (char === "<") angle = true;
    else if (char === ">") angle = false;
    else if (char === "," && !angle) {
      entries.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  const unclosed = quoted ? "a quote" : angle ? "an angle bracket" : comment > 0 ? "a comment" : null;
  if (unclosed) throw new Error(`${text.trim()} has ${unclosed} that is not closed`);
  entries.push(current);
  return entries.map((entry) => entry.trim()).filter(Boolean);
}

/**
 * An address-list flag: each occurrence is one complete address list (RFC 5322 commas, see `splitAddresses`), and
 * repeated flags add up: --to '"Doe, Jane" <jane@x.dev>, bo@x.dev' --to cy@x.dev.
 */
export const addresses = (values: Values, name: string): string[] => {
  const value = values[name];
  const raw = Array.isArray(value) ? (value as string[]) : typeof value === "string" ? [value] : [];
  return raw.flatMap((item) => {
    try {
      return splitAddresses(item);
    } catch (error) {
      throw usage(
        `--${name}: ${(error as Error).message}.`,
        "Quote a display name that has a comma: --to '\"Doe, Jane\" <jane@example.com>'.",
      );
    }
  });
};

export const bool = (values: Values, name: string): boolean => values[name] === true;

export function int(values: Values, name: string, range: { min: number; max: number }): number | undefined {
  const raw = str(values, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max)
    throw usage(`--${name} must be a whole number from ${range.min} to ${range.max}.`);
  return value;
}

/** `5s`, `500ms`, `2m` or a number of seconds, in milliseconds. */
export function duration(values: Values, name: string, fallbackMs: number): number {
  const raw = str(values, name);
  if (raw === undefined) return fallbackMs;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(raw.trim());
  if (!match) throw usage(`--${name} takes a duration such as 2s, 500ms or 1m.`);
  const amount = Number(match[1]);
  const ms = match[2] === "ms" ? amount : match[2] === "m" ? amount * 60_000 : amount * 1000;
  if (ms < 250) throw usage(`--${name} must be at least 250ms.`);
  return ms;
}

/** `key=value` pairs from a repeated flag. */
export function pairs(values: Values, name: string): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = values[name];
  for (const item of Array.isArray(raw) ? (raw as string[]) : typeof raw === "string" ? [raw] : []) {
    const at = item.indexOf("=");
    if (at <= 0) throw usage(`--${name} takes key=value, got "${item}".`);
    out[item.slice(0, at).trim()] = item.slice(at + 1);
  }
  return out;
}

export function arg(args: string[], index: number, name: string): string {
  const value = args[index];
  if (value === undefined || value === "") throw usage(`Missing <${name}>.`);
  return value;
}

/**
 * Asks before something that cannot be undone. `--yes` skips the question; without a terminal to ask on, the
 * command refuses rather than guess.
 */
export async function confirm(input: CommandInput, question: string): Promise<void> {
  if (bool(input.values, "yes")) return;
  if (input.ctx.stdin.isTTY !== true) throw usage(`${question} Pass --yes to confirm when not at a terminal.`);
  const answer = await input.ctx.prompt(`${question} [y/N] `);
  if (!/^y(es)?$/i.test(answer.trim())) throw new CliError("Canceled.", { name: "canceled" });
}

export const YES: Record<string, OptionSpec> = { yes: { type: "boolean", short: "y", description: "Do not ask for confirmation." } };

export const PAGE: Record<string, OptionSpec> = {
  limit: { type: "string", value: "N", description: "Items per page, 1 to 100 (default 20)." },
  after: { type: "string", value: "ID", description: "Start after this id (the last id of the previous page)." },
};
