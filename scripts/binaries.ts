/**
 * Standalone `isent` binaries with `bun build --compile`: no Node.js needed to run them.
 *
 *   bun scripts/binaries.ts            # every target, into dist/bin/ (never in the npm package: `files`)
 *   bun scripts/binaries.ts darwin-arm64 linux-x64
 *
 * Bun cross-compiles, so every target builds on one machine (CI uses ubuntu). Each binary is packed with the README
 * and LICENSE as isent-<version>-<target>.tar.gz (.zip for Windows), and the checksums go to SHA256SUMS.
 *
 * A compiled Bun program loads `.env` and `bunfig.toml` from the folder it runs in unless told not to: the binaries are
 * built with that off (`compileArgs`), so a file in whatever folder `isent` runs in cannot set ISENT_BASE_URL or
 * preload code.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"] as const;

/** `bun build` arguments for one binary: nothing is read from the working folder at run time. */
export function compileArgs(entry: string, target: string, outfile: string): string[] {
  return [
    "build",
    entry,
    "--compile",
    "--minify",
    `--target=bun-${target}`,
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    "--outfile",
    outfile,
  ];
}

const root = fileURLToPath(new URL("..", import.meta.url));
function main(): void {
  const out = join(root, "dist", "bin");
  const stage = join(root, "dist", "bin-stage");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

  const requested = process.argv.slice(2);
  for (const name of requested) {
    if (!(TARGETS as readonly string[]).includes(name)) throw new Error(`Unknown target ${name}. Targets: ${TARGETS.join(", ")}`);
  }
  const targets = requested.length ? requested : [...TARGETS];

  rmSync(out, { recursive: true, force: true });
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  mkdirSync(stage, { recursive: true });

  const sums: string[] = [];
  try {
    for (const target of targets) {
      const windows = target.startsWith("windows");
      const name = `isent-${version}-${target}`;
      const dir = join(stage, name);
      mkdirSync(dir, { recursive: true });
      const binary = join(dir, windows ? "isent.exe" : "isent");
      execFileSync("bun", compileArgs(join(root, "src/cli.ts"), target, binary), { stdio: "inherit" });
      copyFileSync(join(root, "README.md"), join(dir, "README.md"));
      copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
      const archive = windows ? `${name}.zip` : `${name}.tar.gz`;
      const archivePath = join(out, archive);
      if (windows) execFileSync("zip", ["-qr", archivePath, name], { cwd: stage });
      else execFileSync("tar", ["-czf", archivePath, name], { cwd: stage });
      sums.push(`${createHash("sha256").update(readFileSync(archivePath)).digest("hex")}  ${archive}`);
      console.log(`${target.padEnd(14)} dist/bin/${archive}`);
    }
    writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
