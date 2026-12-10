/**
 * What `bun pm pack` (the release's packer, scripts/release/publish-npm.mjs) puts in the isent-cli tarball: only the
 * portable package. The native binaries (scripts/binaries.ts writes them to dist/bin) and anything else a local build
 * leaves in dist must never ship in it; `files` in package.json names only dist's top-level .js and .d.ts.
 *
 *   bun scripts/check-pack.ts        # part of `check:package`: exits 1 and lists what does not belong
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The files the npm package may hold. */
export const ALLOWED = /^(package\.json|README\.md|LICENSE|dist\/[^/]+\.(js|d\.ts))$/;

/** The paths `bun pm pack --dry-run` would pack from `dir`. */
export function packedFiles(dir: string): string[] {
  const output = execFileSync("bun", ["pm", "pack", "--dry-run"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return [...output.matchAll(/^packed \S+ (.+)$/gm)].map((match) => (match[1] as string).trim());
}

/** The packed paths that do not belong in the package. */
export const unexpected = (files: readonly string[]): string[] => files.filter((file) => !ALLOWED.test(file));

function main(): void {
  const files = packedFiles(fileURLToPath(new URL("..", import.meta.url)));
  const bad = unexpected(files);
  if (!files.includes("dist/cli.js")) bad.push("(dist/cli.js is missing: run `bun run build` first)");
  if (bad.length) {
    console.error(`isent-cli: the tarball would hold files that do not belong in it:\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`isent-cli: the tarball holds ${files.length} files, no native binary.`);
}

if (import.meta.main) main();
