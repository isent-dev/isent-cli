import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { packedFiles, unexpected } from "../scripts/check-pack";
import { tempDir } from "./helpers";

const root = join(import.meta.dirname, "..");

/** A copy of the package as a build leaves it, native binaries included, with `files` as given. */
function builtPackage(files: string[]): string {
  const dir = tempDir("isent-cli-pack-");
  const { dependencies: _, devDependencies: __, ...json } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...json, files }));
  for (const name of ["README.md", "LICENSE"]) writeFileSync(join(dir, name), readFileSync(join(root, name)));
  const target = join(dir, "dist", "bin", "isent-0.0.0-darwin-arm64");
  mkdirSync(target, { recursive: true });
  for (const name of ["cli.js", "cli.d.ts", "index.js", "index.d.ts", "run-Dra2Jyxl.js"]) writeFileSync(join(dir, "dist", name), "");
  writeFileSync(join(target, "isent"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
  writeFileSync(join(dir, "dist", "bin", "isent-0.0.0-darwin-arm64.tar.gz"), "");
  writeFileSync(join(dir, "dist", "bin", "SHA256SUMS"), "");
  return dir;
}

describe("the npm tarball", () => {
  it("holds the portable package only, even after a native build", () => {
    const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const packed = packedFiles(builtPackage(files));
    expect(packed).toContain("dist/cli.js");
    expect(packed).toContain("dist/index.d.ts");
    expect(unexpected(packed)).toEqual([]);
  });

  it("the check catches native binaries when `files` lets them in", () => {
    const packed = packedFiles(builtPackage(["dist", "README.md", "LICENSE"]));
    expect(unexpected(packed)).toEqual(
      expect.arrayContaining(["dist/bin/isent-0.0.0-darwin-arm64/isent", "dist/bin/isent-0.0.0-darwin-arm64.tar.gz"]),
    );
  });
});
