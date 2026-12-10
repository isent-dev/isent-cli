import type { Context } from "./context";
import type { CliError } from "./errors";

type Paint = (text: string) => string;

export interface Colors {
  bold: Paint;
  dim: Paint;
  red: Paint;
  green: Paint;
  yellow: Paint;
  cyan: Paint;
}

const sgr =
  (open: number, close: number): Paint =>
  (text) =>
    `\u001b[${open}m${text}\u001b[${close}m`;
const plain: Paint = (text) => text;

/** The SGR codes the colours above use: with colour on, the only escape sequences that reach the terminal. */
const OWN_SGR = new Set(["\u001b[1m", "\u001b[2m", "\u001b[22m", "\u001b[31m", "\u001b[32m", "\u001b[33m", "\u001b[36m", "\u001b[39m"]);

/**
 * What a terminal acts on, in one pass: escape sequences (CSI `ESC [` … final byte; the string ones, OSC `ESC ]`, DCS
 * `ESC P`, SOS, PM and APC, up to their BEL or ST terminator, or the next ESC, or the end; the two-byte rest such as
 * `ESC 7`, `ESC c`, `ESC ( B`), then single control characters: C0 but tab and newline, DEL, and C1 (8-bit CSI, OSC).
 */
const TERMINAL_CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is what it is for.
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[\]PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[ -/]*[0-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Text that is safe to print on a terminal: no escape sequences and no control characters but tab and newline, so a
 * string from the server (a subject, a name, an error message) cannot move the cursor, clear the screen, retitle the
 * window, write the clipboard or rewrite a line with a carriage return. `keep` lets the CLI's own colour codes through.
 */
export function terminalSafe(text: string, keep: ReadonlySet<string> = new Set()): string {
  return text.replace(TERMINAL_CONTROL, (match) => (keep.has(match) ? match : ""));
}

/**
 * JSON for a terminal: JSON.stringify escapes C0 controls but writes DEL and C1 (U+007F to U+009F) as they are; this
 * escapes those too, so the JSON stays exact and prints nothing a terminal acts on.
 */
export function terminalJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export interface Column<T> {
  header: string;
  value: (row: T) => unknown;
  /** Colours the padded cell. */
  paint?: (text: string, row: T) => string;
}

function cell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "-";
  if (Array.isArray(value)) return value.length ? value.map(cell).join(", ") : "-";
  if (value instanceof Date) return formatTime(value.toISOString());
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replace(/\s+/g, " ");
}

/** `2026-12-03T01:31:00.000Z` as `2026-12-03 01:31` in UTC: short, sortable, the same for everyone. */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return match ? `${match[1]} ${match[2]}` : iso;
}

/**
 * What the CLI prints. Human tables and colours when stdout is a terminal; JSON when it is not, or with --json.
 * Data goes to stdout; progress, prompts and errors go to stderr.
 */
export class Output {
  readonly json: boolean;
  readonly c: Colors;
  readonly #ctx: Context;
  /** The escape sequences that may reach the terminal: the colours', when colour is on. */
  readonly #keep: ReadonlySet<string>;

  constructor(ctx: Context, options: { json?: boolean; color?: boolean } = {}) {
    this.#ctx = ctx;
    this.json = options.json === true || ctx.stdout.isTTY !== true;
    const env = ctx.env;
    const color =
      options.color !== false &&
      env.NO_COLOR === undefined &&
      (env.FORCE_COLOR ? env.FORCE_COLOR !== "0" : ctx.stdout.isTTY === true && env.TERM !== "dumb");
    this.c = color
      ? { bold: sgr(1, 22), dim: sgr(2, 22), red: sgr(31, 39), green: sgr(32, 39), yellow: sgr(33, 39), cyan: sgr(36, 39) }
      : { bold: plain, dim: plain, red: plain, green: plain, yellow: plain, cyan: plain };
    this.#keep = color ? OWN_SGR : new Set();
  }

  /**
   * A line on stdout. `line` and `note` are where everything the CLI prints goes through, server strings included:
   * both strip what a terminal would act on (`terminalSafe`).
   */
  line(text = ""): void {
    this.#ctx.stdout.write(`${terminalSafe(text, this.#keep)}\n`);
  }

  /** A line on stderr: progress and notes, kept out of the data. */
  note(text = ""): void {
    this.#ctx.stderr.write(`${terminalSafe(text, this.#keep)}\n`);
  }

  warn(text: string): void {
    this.note(`${this.c.yellow("warning:")} ${text}`);
  }

  /** In JSON mode, `value` as JSON on stdout; otherwise the human rendering. */
  result(value: unknown, human: () => void): void {
    if (this.json) this.line(terminalJson(value, 2));
    else human();
  }

  /** One JSON object per line (streams: `logs tail`, `webhooks listen`). */
  event(value: unknown, human: () => void): void {
    if (this.json) this.line(terminalJson(value));
    else human();
  }

  table<T>(rows: readonly T[], columns: readonly Column<T>[], empty = "Nothing here yet."): void {
    if (rows.length === 0) {
      this.line(this.c.dim(empty));
      return;
    }
    const cells = rows.map((row) => columns.map((column) => cell(column.value(row))));
    const widths = columns.map((column, i) => Math.max(column.header.length, ...cells.map((r) => (r[i] as string).length)));
    const max = this.#ctx.stdout.columns ?? 0;
    // On a narrow terminal, the last column gives way first.
    if (max > 0) {
      const total = widths.reduce((sum, w) => sum + w, 0) + (widths.length - 1) * 2;
      const last = widths.length - 1;
      if (total > max && widths[last] !== undefined)
        widths[last] = Math.max(columns[last]?.header.length ?? 0, (widths[last] as number) - (total - max));
    }
    const pad = (text: string, width: number) => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width));
    this.line(this.c.dim(columns.map((column, i) => pad(column.header, widths[i] as number)).join("  ")).trimEnd());
    rows.forEach((row, r) => {
      const line = columns.map((column, i) => {
        const text = pad(cells[r]?.[i] as string, widths[i] as number);
        return column.paint ? column.paint(text, row) : text;
      });
      this.line(line.join("  ").trimEnd());
    });
  }

  /** Label and value pairs, aligned. */
  fields(pairs: readonly (readonly [string, unknown])[]): void {
    const width = Math.max(...pairs.map(([label]) => label.length));
    for (const [label, value] of pairs) this.line(`${this.c.dim(label.padEnd(width))}  ${cell(value)}`);
  }

  /** The status word in its colour. */
  status(text: string): string {
    const trimmed = text.trim();
    if (/^(delivered|verified|enabled|succeeded|sent|opened|clicked|published|ok)$/.test(trimmed)) return this.c.green(text);
    if (/^(bounced|failed|complained|disabled|canceled|suppressed|fail)$/.test(trimmed)) return this.c.red(text);
    if (/^(queued|scheduled|pending|retrying|delivery_delayed|temporary_failure|not_started|draft|warn)$/.test(trimmed))
      return this.c.yellow(text);
    return text;
  }

  /** The error on stderr: JSON in JSON mode, otherwise name, message, request id and a hint. */
  error(error: CliError): void {
    if (this.json) {
      this.note(
        terminalJson({ error: { name: error.code, message: error.message, statusCode: error.statusCode, requestId: error.requestId } }),
      );
      return;
    }
    const status = error.statusCode ? ` (${error.statusCode})` : "";
    const name = error.code === "error" || error.code === "usage" ? "" : ` ${error.code}${status}:`;
    this.note(`${this.c.red("error:")}${name} ${error.message}`);
    if (error.requestId) this.note(`  ${this.c.dim("request id:")} ${error.requestId}`);
    if (error.hint) this.note(`  ${this.c.dim(error.hint)}`);
  }
}
