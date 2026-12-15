import { parseArgs } from "node:util";
import { type Command, GLOBAL_OPTIONS, type OptionSpec, type Values } from "./command";
import { ALL_COMMANDS } from "./commands/index";
import type { Context } from "./context";
import { CliError, EXIT, usage } from "./errors";
import { Output, terminalSafe } from "./output";
import { explainExpiredKey, type GlobalFlags } from "./session";
import { VERSION } from "./version";

export const COMMANDS: readonly Command[] = ALL_COMMANDS;

/** Option names whose value is the next argument, for finding the command words among the arguments. */
const VALUE_OPTIONS = new Set<string>();
for (const command of [{ options: GLOBAL_OPTIONS }, ...COMMANDS]) {
  for (const [name, spec] of Object.entries(command.options ?? {})) {
    if (spec.type === "string") {
      VALUE_OPTIONS.add(`--${name}`);
      if (spec.short) VALUE_OPTIONS.add(`-${spec.short}`);
    }
  }
}

/** The leading words of the command line (skipping options and their values). */
function words(argv: readonly string[]): { words: string[]; rest: string[] } {
  const found: string[] = [];
  const rest: string[] = [];
  let i = 0;
  for (; i < argv.length && found.length < 3; i++) {
    const token = argv[i] as string;
    if (token === "--") break;
    if (token.startsWith("-")) {
      rest.push(token);
      if (VALUE_OPTIONS.has(token) && !token.includes("=") && i + 1 < argv.length) rest.push(argv[++i] as string);
      continue;
    }
    found.push(token);
  }
  return { words: found, rest: [...rest, ...argv.slice(i)] };
}

function optionLines(options: Record<string, OptionSpec>): string[] {
  const rows = Object.entries(options).map(([name, spec]) => {
    const flag = `${spec.short ? `-${spec.short}, ` : "    "}--${name}${spec.type === "string" ? ` ${spec.value ?? "VALUE"}` : ""}`;
    return [flag, spec.description] as const;
  });
  const width = Math.max(...rows.map(([flag]) => flag.length));
  return rows.map(([flag, description]) => `  ${flag.padEnd(width)}  ${description}`);
}

const GROUPS: readonly [string, string][] = [
  ["Account", "login logout whoami profiles"],
  ["Email", "send emails received-emails logs"],
  ["Resources", "domains keys webhooks templates contacts events"],
  ["Tools", "doctor mcp workspace"],
];

export function mainHelp(): string {
  const lines = [`isent ${VERSION}: the isent email API from your terminal.`, "", "Usage: isent <command> [options]", ""];
  for (const [title, names] of GROUPS) {
    lines.push(`${title}:`);
    for (const name of names.split(" ")) {
      for (const command of COMMANDS.filter((c) => c.name === name || c.name.startsWith(`${name} `))) {
        lines.push(`  ${`${command.name}${command.args ? ` ${command.args}` : ""}`.padEnd(32)} ${command.summary}`);
      }
    }
    lines.push("");
  }
  lines.push(
    "Global options:",
    ...optionLines({ ...GLOBAL_OPTIONS, version: { type: "boolean", short: "v", description: "Show the version." } }),
  );
  lines.push(
    "",
    "Environment: ISENT_API_KEY (overrides the stored key), ISENT_PROFILE, ISENT_BASE_URL, ISENT_APP_URL, NO_COLOR.",
    "Output is a table on a terminal and JSON otherwise (or with --json). Run `isent <command> --help` for details.",
  );
  return `${lines.join("\n")}\n`;
}

export function commandHelp(command: Command): string {
  const lines = [
    `${command.summary}`,
    "",
    `Usage: isent ${command.name}${command.args ? ` ${command.args}` : ""}${command.options ? " [options]" : ""}`,
  ];
  if (command.options) lines.push("", "Options:", ...optionLines(command.options));
  lines.push("", "Global options:", ...optionLines(GLOBAL_OPTIONS));
  if (command.details) lines.push("", command.details);
  return `${lines.join("\n")}\n`;
}

function groupHelp(group: string): string | null {
  const members = COMMANDS.filter((c) => c.name.startsWith(`${group} `));
  if (!members.length) return null;
  const lines = [`Usage: isent ${group} <command> [options]`, "", "Commands:"];
  for (const c of members) lines.push(`  ${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(32)} ${c.summary}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Runs one command line (without the program name) and returns the exit code. Everything the CLI touches comes
 * from `ctx`, so tests run it in memory.
 */
export async function run(argv: readonly string[], ctx: Context): Promise<number> {
  const early = new Output(ctx, { json: argv.includes("--json"), color: !argv.includes("--no-color") });
  try {
    const { words: found, rest } = words(argv);
    if (found.length === 0) {
      if (rest.includes("--version") || rest.includes("-v")) {
        ctx.stdout.write(`${VERSION}\n`);
        return EXIT.ok;
      }
      if (rest.length && !rest.includes("--help") && !rest.includes("-h"))
        throw usage(`Unknown option ${rest[0]?.split("=")[0]}.`, "Run `isent --help`.");
      ctx.stdout.write(mainHelp());
      return EXIT.ok;
    }
    if (found[0] === "help") {
      const target = COMMANDS.find((c) => c.name === found.slice(1).join(" ")) ?? COMMANDS.find((c) => c.name === found[1]);
      ctx.stdout.write(target ? commandHelp(target) : ((found[1] && groupHelp(found[1])) ?? mainHelp()));
      return EXIT.ok;
    }
    const two = found.slice(0, 2).join(" ");
    let command = COMMANDS.find((c) => c.name === two);
    let consumed = 2;
    if (!command) {
      command = COMMANDS.find((c) => c.name === found[0]);
      consumed = 1;
    }
    if (!command) {
      const group = groupHelp(found[0] as string);
      if (group && found.length === 1) {
        ctx.stdout.write(group);
        return rest.includes("--help") || rest.includes("-h") ? EXIT.ok : EXIT.usage;
      }
      throw usage(
        group ? `Unknown command "${two}".` : `Unknown command "${found[0]}".`,
        group ? `Run \`isent ${found[0]} --help\`.` : "Run `isent --help`.",
      );
    }
    // Words after the command name are its positionals: put them back.
    const args = [...found.slice(consumed), ...rest];
    let parsed: { values: Values; positionals: string[] };
    try {
      parsed = parseArgs({
        args,
        options: { ...GLOBAL_OPTIONS, ...command.options } as never,
        allowPositionals: true,
        strict: true,
      }) as { values: Values; positionals: string[] };
    } catch (error) {
      throw usage(
        error instanceof Error ? (error.message.split("\n")[0] ?? "Invalid arguments.") : String(error),
        `Run \`isent ${command.name} --help\`.`,
      );
    }
    if (parsed.values.help === true) {
      ctx.stdout.write(commandHelp(command));
      return EXIT.ok;
    }
    const flags: GlobalFlags = {
      profile: typeof parsed.values.profile === "string" ? parsed.values.profile : undefined,
      json: parsed.values.json === true,
      noColor: parsed.values["no-color"] === true,
    };
    const out = new Output(ctx, { json: flags.json, color: !flags.noColor });
    try {
      await command.run({ ctx, out, flags, values: parsed.values, args: parsed.positionals });
      return EXIT.ok;
    } catch (error) {
      return report(out, await explainExpiredKey(ctx, flags, error), ctx);
    }
  } catch (error) {
    return report(early, error, ctx);
  }
}

function report(out: Output, error: unknown, ctx: Context): number {
  if (error instanceof CliError) {
    out.error(error);
    return error.exitCode;
  }
  const message = error instanceof Error ? error.message : String(error);
  out.error(new CliError(message, { name: "error" }));
  if (ctx.env.ISENT_DEBUG && error instanceof Error && error.stack) ctx.stderr.write(`${terminalSafe(error.stack)}\n`);
  return EXIT.failure;
}
