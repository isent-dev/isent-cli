// Is the CLI release of an isent-cli version complete? Checked piece by piece, so a missing or wrong piece is named:
// - the GitHub release v<version> has SHA256SUMS, which lists exactly the five archives (one per target of
//   scripts/binaries.ts), every archive is attached with the checksum SHA256SUMS gives it (GitHub's asset
//   digest), and (when --verify-attestations is passed) each attached archive carries a GitHub build provenance
//   attestation signed by release-cli.yml for the release tag and source commit;
// - Formula/isent.rb in isent-dev/homebrew-tap matches the canonical rendered formula for that version byte for byte.
//
//   node scripts/release/cli-release.mjs release   --version V [--verify-attestations --source-sha SHA]
//   node scripts/release/cli-release.mjs status    --version V [--verify-attestations --source-sha SHA]
//   node scripts/release/cli-release.mjs verify    --version V [--verify-attestations --source-sha SHA]
//   node scripts/release/cli-release.mjs check-dir --version V --dir DIR
//   node scripts/release/cli-release.mjs render    --version V --sums FILE [--template FILE] [--out FILE]
//   node scripts/release/cli-release.mjs tap-guard --version V --formula FILE
//
// Needs GITHUB_TOKEN (or GH_TOKEN) and GITHUB_REPOSITORY for remote checks. Node 18+, no dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { annotate, assertVersion, get, isSha, REPOSITORY, setOutput, sha256File } from "./lib.mjs";

export const TAP = "isent-dev/homebrew-tap";
export const FORMULA = "Formula/isent.rb";
export const DEFAULT_TEMPLATE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../../homebrew/isent.rb.tmpl");

// scripts/binaries.ts TARGETS; Windows ships a .zip, the others a .tar.gz. Homebrew installs the four
// that are not Windows.
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"];
export const BREW_TARGETS = TARGETS.filter((target) => !target.startsWith("windows"));
export const archive = (version, target) => `isent-${version}-${target}.${target.startsWith("windows") ? "zip" : "tar.gz"}`;

let cachedDefaultTemplate = null;
const defaultTemplate = () => {
  if (cachedDefaultTemplate == null) cachedDefaultTemplate = readFileSync(DEFAULT_TEMPLATE_PATH, "utf8");
  return cachedDefaultTemplate;
};

// SHA256SUMS (`<sha256>  <file>` or `<sha256> *<file>`) as a Map of file name to checksum. Rejects duplicate or
// malformed non-empty lines by tracking line errors on `sums.malformed` / `sums.duplicates`.
export const parseSums = (text) => {
  const sums = new Map();
  const malformed = [];
  const duplicates = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{64}) [ *]?(\S+)$/);
    if (!match) {
      malformed.push(line);
      continue;
    }
    if (sums.has(match[2])) duplicates.push(match[2]);
    sums.set(match[2], match[1]);
  }
  Object.defineProperty(sums, "malformed", { value: malformed, enumerable: false });
  Object.defineProperty(sums, "duplicates", { value: duplicates, enumerable: false });
  return sums;
};

// What is wrong with the release: `sums` the parsed SHA256SUMS (null when it is not attached), `assets` the
// release's assets ({ name, digest: "sha256:<hex>" }). Empty when complete.
export const releaseProblems = (version, sums, assets) => {
  if (!sums) return ["SHA256SUMS is not attached"];
  const problems = [];
  for (const bad of sums.malformed ?? []) problems.push(`SHA256SUMS has a malformed line: ${bad}`);
  for (const dup of sums.duplicates ?? []) problems.push(`SHA256SUMS lists ${dup} more than once`);
  const expected = TARGETS.map((target) => archive(version, target));
  const allowedAssets = new Set([...expected, "SHA256SUMS"]);
  for (const name of expected) if (!sums.has(name)) problems.push(`SHA256SUMS does not list ${name}`);
  for (const name of sums.keys())
    if (!expected.includes(name)) problems.push(`SHA256SUMS lists ${name}, which is not a ${version} archive`);
  const byName = new Map();
  for (const asset of assets) {
    if (byName.has(asset.name)) problems.push(`release attaches ${asset.name} more than once`);
    byName.set(asset.name, asset);
    if (!allowedAssets.has(asset.name)) {
      problems.push(`release attaches unexpected asset ${asset.name}`);
    }
  }
  for (const name of expected) {
    const asset = byName.get(name);
    if (!asset) problems.push(`${name} is not attached`);
    else if (sums.has(name) && asset.digest !== `sha256:${sums.get(name)}`) {
      problems.push(`${name} is attached with ${asset.digest ?? "no digest"}, but SHA256SUMS says sha256:${sums.get(name)}`);
    }
  }
  return problems;
};

// Checks a local build directory containing SHA256SUMS and the 5 archives before uploading to GitHub.
export const directoryProblems = (version, dir) => {
  const sumsPath = join(dir, "SHA256SUMS");
  let sumsStat;
  try {
    sumsStat = lstatSync(sumsPath);
  } catch (error) {
    if (error?.code === "ENOENT") return ["SHA256SUMS is missing"];
    throw error;
  }
  if (sumsStat.isSymbolicLink() || !sumsStat.isFile()) {
    return ["SHA256SUMS is not a regular file"];
  }
  const sums = parseSums(readFileSync(sumsPath, "utf8"));
  const assets = [];
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry);
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      assets.push({ name: entry });
      continue;
    }
    if (entry === "SHA256SUMS") {
      assets.push({ name: entry });
      continue;
    }
    assets.push({ name: entry, digest: `sha256:${sha256File(file)}` });
  }
  return releaseProblems(version, sums, assets);
};

// Renders the canonical Formula/isent.rb text from homebrew/isent.rb.tmpl and a validated SHA256SUMS Map.
export const renderFormula = (version, sums, template = defaultTemplate()) => {
  assertVersion(version, "semver", "the isent-cli version");
  if (!sums) throw new Error("SHA256SUMS is required to render the formula");
  for (const bad of sums.malformed ?? []) throw new Error(`SHA256SUMS has a malformed line: ${bad}`);
  for (const dup of sums.duplicates ?? []) throw new Error(`SHA256SUMS lists ${dup} more than once`);
  for (const target of TARGETS) {
    const name = archive(version, target);
    const digest = sums.get(name);
    if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`SHA256SUMS has no valid sha256 for ${name}`);
  }
  const stripped = template.replace(/^# The release job fills the placeholders[\s\S]*?^# {3}\{\{SHA256_LINUX_X64\}\}\r?\n/m, "");
  const rendered = stripped
    .replaceAll("{{VERSION}}", version)
    .replace("{{SHA256_DARWIN_ARM64}}", sums.get(archive(version, "darwin-arm64")))
    .replace("{{SHA256_DARWIN_X64}}", sums.get(archive(version, "darwin-x64")))
    .replace("{{SHA256_LINUX_ARM64}}", sums.get(archive(version, "linux-arm64")))
    .replace("{{SHA256_LINUX_X64}}", sums.get(archive(version, "linux-x64")));
  if (rendered.includes("{{") || rendered.includes("}}")) {
    throw new Error("A placeholder was left in the rendered formula");
  }
  return rendered;
};

// What is wrong with the tap's formula (`formula` its text, null when missing), against the release's SHA256SUMS and
// the canonical rendered template (catches swapped platform hashes, altered download URLs, or modified Ruby blocks).
export const formulaProblems = (version, sums, formula, template = defaultTemplate()) => {
  if (formula == null) return [`${TAP} has no ${FORMULA}`];
  const problems = [];
  if (!formula.includes(`version "${version}"`)) {
    const current = formula.match(/version "([^"]*)"/)?.[1];
    problems.push(`${FORMULA} is at ${current ?? "no version"}, not ${version}`);
  }
  for (const target of BREW_TARGETS) {
    const sum = sums?.get(archive(version, target));
    if (!sum) problems.push(`no checksum for ${archive(version, target)} to check ${FORMULA} against`);
    else if (!formula.includes(`sha256 "${sum}"`)) problems.push(`${FORMULA} does not have the ${target} checksum ${sum}`);
  }
  if (problems.length === 0) {
    let canonical;
    try {
      canonical = renderFormula(version, sums, template);
    } catch (error) {
      problems.push(error.message);
      return problems;
    }
    if (formula !== canonical) {
      problems.push(
        `${FORMULA} does not match the canonical rendered formula for ${version} (swapped platform checksums, line endings, or modified Ruby)`,
      );
    }
  }
  return problems;
};

// SemVer 2.0.0 comparison (< 0 when a < b, 0 when a === b, > 0 when a > b), using BigInt for arbitrary-length numeric
// identifiers so integers past 2^53 - 1 never collide under IEEE-754 rounding.
const cmpBigInt = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

export const compareSemver = (a, b) => {
  assertVersion(a, "semver");
  assertVersion(b, "semver");
  const dashA = a.indexOf("-");
  const dashB = b.indexOf("-");
  const coreA = dashA === -1 ? a : a.slice(0, dashA);
  const preA = dashA === -1 ? "" : a.slice(dashA + 1);
  const coreB = dashB === -1 ? b : b.slice(0, dashB);
  const preB = dashB === -1 ? "" : b.slice(dashB + 1);
  const numsA = coreA.split(".").map((part) => BigInt(part));
  const numsB = coreB.split(".").map((part) => BigInt(part));
  for (let i = 0; i < 3; i++) {
    if (numsA[i] !== numsB[i]) return cmpBigInt(numsA[i], numsB[i]);
  }
  if (!preA && !preB) return 0;
  if (!preA) return 1; // normal release > prerelease
  if (!preB) return -1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    if (partsA[i] === undefined) return -1;
    if (partsB[i] === undefined) return 1;
    if (partsA[i] === partsB[i]) continue;
    const numA = /^\d+$/.test(partsA[i]) ? BigInt(partsA[i]) : null;
    const numB = /^\d+$/.test(partsB[i]) ? BigInt(partsB[i]) : null;
    if (numA !== null && numB !== null) return cmpBigInt(numA, numB);
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return partsA[i] < partsB[i] ? -1 : 1;
  }
  return 0;
};

// Returns a problem description if updating Formula/isent.rb to `nextVersion` would downgrade an existing newer version.
export const tapDowngradeProblem = (existingFormulaText, nextVersion) => {
  if (!existingFormulaText) return null;
  const current = existingFormulaText.match(/^\s*version\s+"([^"]+)"/m)?.[1];
  if (!current) return `${FORMULA} has no readable version string`;
  if (compareSemver(current, nextVersion) > 0) {
    return `${FORMULA} is already at newer version ${current}; refusing to downgrade the tap to ${nextVersion}`;
  }
  return null;
};

const api = (token) => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

// Resolves a Git tag (`refs/tags/<tagName>`) on `repo` to its peeled commit SHA (dereferencing annotated tag objects),
// or null when the tag does not exist (HTTP 404).
export const fetchTagCommitSha = async (tagName, { repo = REPOSITORY, token, fetchImpl = fetch } = {}) => {
  const ref = await get(`https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(tagName)}`, {
    headers: api(token),
    fetchImpl,
  });
  if (ref.status === 404) return null;
  if (ref.status !== 200) throw new Error(`Git tag ${tagName}: ${ref.status}`);
  let obj = ref.body?.object;
  for (let depth = 0; obj?.type === "tag" && depth < 8; depth++) {
    const tagObj = await get(`https://api.github.com/repos/${repo}/git/tags/${obj.sha}`, {
      headers: api(token),
      fetchImpl,
    });
    if (tagObj.status !== 200) throw new Error(`Git tag object ${tagName} (${obj.sha}): ${tagObj.status}`);
    obj = tagObj.body?.object;
  }
  if (obj?.type !== "commit" || !isSha(obj.sha)) {
    throw new Error(`Git tag ${tagName} does not peel to a 40-char commit SHA`);
  }
  return obj.sha;
};

// Verifies that `refs/tags/v<version>` resolves to `sourceSha` (or is absent only when `allowMissing` is true).
export const verifyReleaseTagCommit = async (
  version,
  sourceSha,
  { repo = REPOSITORY, token, fetchImpl = fetch, allowMissing = false } = {},
) => {
  if (!isSha(sourceSha)) throw new Error(`tag commit check requires a 40-char --source-sha (got ${JSON.stringify(sourceSha)})`);
  const tagName = `v${version}`;
  const tagSha = await fetchTagCommitSha(tagName, { repo, token, fetchImpl });
  if (!tagSha) {
    return allowMissing ? [] : [`Git tag ${tagName} does not exist on ${repo}`];
  }
  if (tagSha.toLowerCase() !== sourceSha.toLowerCase()) {
    return [`Git tag ${tagName} points to ${tagSha}, expected ${sourceSha}`];
  }
  return [];
};

// The release v<version>: { assets, sums, sumsSha256 } (sums/sumsSha256 null without SHA256SUMS), or null when there is no release.
export const fetchRelease = async (version, { repo = REPOSITORY, token, fetchImpl = fetch } = {}) => {
  const release = await get(`https://api.github.com/repos/${repo}/releases/tags/v${version}`, { headers: api(token), fetchImpl });
  if (release.status === 404) return null;
  if (release.status !== 200) throw new Error(`GitHub release v${version}: ${release.status}`);
  const assets = release.body.assets ?? [];
  const sumsAsset = assets.find((asset) => asset.name === "SHA256SUMS");
  if (!sumsAsset) return { assets, sums: null, sumsSha256: null };
  const file = await get(sumsAsset.url, { json: false, headers: { ...api(token), accept: "application/octet-stream" }, fetchImpl });
  if (file.status !== 200) throw new Error(`SHA256SUMS of v${version}: ${file.status}`);
  const sumsSha256 = createHash("sha256").update(file.body).digest("hex");
  return { assets, sums: parseSums(file.body.toString("utf8")), sumsSha256, sumsRaw: Buffer.from(file.body) };
};

const defaultExec = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

const verifyAttestedSubject = (rawJson, expectedName, expectedSha256) => {
  let entries;
  try {
    entries = JSON.parse(rawJson);
  } catch {
    return `gh attestation verify did not return valid JSON for ${expectedName}`;
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    return `gh attestation verify returned no verified attestations for ${expectedName}`;
  }
  const matched = entries.some((entry) =>
    (entry?.verificationResult?.statement?.subject ?? []).some(
      (subj) => subj?.name === expectedName && String(subj?.digest?.sha256 ?? "").toLowerCase() === expectedSha256.toLowerCase(),
    ),
  );
  if (!matched) {
    return `verified attestation subject does not bind filename ${expectedName} to sha256:${expectedSha256}`;
  }
  return null;
};

// Downloads SHA256SUMS and every archive of v<version>, checks each SHA-256 against SHA256SUMS, and verifies
// GitHub build provenance attestations (including exact subject filename-to-sha256 binding) for SHA256SUMS and all five
// archives against release-cli.yml, the release tag, and the expected source commit SHA.
export const verifyReleaseAttestations = async (
  version,
  release,
  { repo = REPOSITORY, token, sourceSha, expectedSumsSha256, fetchImpl = fetch, exec = defaultExec } = {},
) => {
  if (!isSha(sourceSha)) throw new Error(`--verify-attestations requires a 40-char --source-sha (got ${JSON.stringify(sourceSha)})`);
  const dir = mkdtempSync(join(tmpdir(), "isent-cli-attest-"));
  const problems = await verifyReleaseTagCommit(version, sourceSha, { repo, token, fetchImpl });
  const env = { ...process.env, ...(token ? { GH_TOKEN: token } : {}) };
  const verifyFileAttestation = (localPath, expectedName, expectedSha) => {
    try {
      const out = exec(
        "gh",
        [
          "attestation",
          "verify",
          localPath,
          "--repo",
          repo,
          "--signer-workflow",
          `${repo}/.github/workflows/release-cli.yml`,
          "--source-digest",
          sourceSha,
          "--source-ref",
          `refs/tags/v${version}`,
          "--deny-self-hosted-runners",
          "--format",
          "json",
        ],
        { env },
      );
      const subjectProblem = verifyAttestedSubject(out, expectedName, expectedSha);
      if (subjectProblem) problems.push(`${expectedName} failed build provenance attestation check: ${subjectProblem}`);
    } catch (error) {
      const detail = String(error.stderr || error.stdout || error.message)
        .trim()
        .split("\n")[0];
      problems.push(`${expectedName} failed build provenance attestation check: ${detail}`);
    }
  };
  try {
    const byName = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
    let sumsBytes = release.sumsRaw;
    if (!sumsBytes) {
      const sumsAsset = byName.get("SHA256SUMS");
      if (!sumsAsset) {
        problems.push(`SHA256SUMS is missing from v${version}`);
      } else {
        const dlSums = await get(sumsAsset.url, { json: false, headers: { ...api(token), accept: "application/octet-stream" }, fetchImpl });
        if (dlSums.status !== 200) problems.push(`could not download SHA256SUMS from v${version} (HTTP ${dlSums.status})`);
        else sumsBytes = Buffer.from(dlSums.body);
      }
    }
    if (sumsBytes) {
      const sumsPath = join(dir, "SHA256SUMS");
      writeFileSync(sumsPath, sumsBytes);
      const actualSumsSha = sha256File(sumsPath);
      if (release.sumsSha256 && actualSumsSha !== release.sumsSha256) {
        problems.push(`SHA256SUMS downloaded with sha256:${actualSumsSha}, expected sha256:${release.sumsSha256}`);
      } else if (expectedSumsSha256 && actualSumsSha !== expectedSumsSha256.trim().toLowerCase()) {
        problems.push(
          `SHA256SUMS digest (${actualSumsSha}) does not match build SHA256SUMS digest (${expectedSumsSha256.trim().toLowerCase()})`,
        );
      } else {
        verifyFileAttestation(sumsPath, "SHA256SUMS", actualSumsSha);
      }
    }
    for (const target of TARGETS) {
      const name = archive(version, target);
      const asset = byName.get(name);
      const expectedSum = release.sums?.get(name);
      if (!asset || !expectedSum) {
        problems.push(`${name} is missing from v${version}`);
        continue;
      }
      const downloaded = await get(asset.url, { json: false, headers: { ...api(token), accept: "application/octet-stream" }, fetchImpl });
      if (downloaded.status !== 200) {
        problems.push(`could not download ${name} from v${version} (HTTP ${downloaded.status})`);
        continue;
      }
      const localPath = join(dir, name);
      writeFileSync(localPath, downloaded.body);
      const actualSum = sha256File(localPath);
      if (actualSum !== expectedSum) {
        problems.push(`${name} downloaded with sha256:${actualSum}, expected sha256:${expectedSum}`);
        continue;
      }
      verifyFileAttestation(localPath, name, actualSum);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return problems;
};

// The tap's formula text, or null when the file (or the tap) does not exist.
export const fetchFormula = async ({ token, fetchImpl = fetch } = {}) => {
  const response = await get(`https://api.github.com/repos/${TAP}/contents/${FORMULA}`, {
    json: false,
    headers: { ...api(token), accept: "application/vnd.github.raw+json" },
    fetchImpl,
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`${TAP} ${FORMULA}: ${response.status}`);
  return response.body.toString("utf8");
};

const main = async () => {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      version: { type: "string" },
      dir: { type: "string" },
      sums: { type: "string" },
      "expected-sums-sha256": { type: "string" },
      template: { type: "string" },
      out: { type: "string" },
      formula: { type: "string" },
      "verify-attestations": { type: "boolean", default: false },
      "require-complete": { type: "boolean", default: false },
      "source-sha": { type: "string" },
    },
  });
  const version = assertVersion(values.version, "semver", "the isent-cli version");

  if (command === "check-dir") {
    if (!values.dir) throw new Error("check-dir requires --dir");
    const problems = directoryProblems(version, resolve(values.dir));
    if (problems.length > 0) {
      for (const problem of problems) annotate("error", "CLI binaries incomplete", problem);
      process.exit(1);
    }
    console.log(`CLI binaries in ${values.dir}: all five ${version} archives match SHA256SUMS`);
    return;
  }

  if (command === "render") {
    if (!values.sums) throw new Error("render requires --sums");
    const sumsPath = resolve(values.sums);
    if (values["expected-sums-sha256"] !== undefined) {
      const expectedSumsSha = values["expected-sums-sha256"].trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expectedSumsSha)) {
        throw new Error(
          `--expected-sums-sha256 must be a 64-char hex SHA-256 digest (got ${JSON.stringify(values["expected-sums-sha256"])})`,
        );
      }
      const actualSumsSha = sha256File(sumsPath);
      if (actualSumsSha !== expectedSumsSha) {
        throw new Error(
          `downloaded SHA256SUMS digest (${actualSumsSha}) does not match attestation-verified SHA256SUMS digest (${expectedSumsSha})`,
        );
      }
    }
    const sums = parseSums(readFileSync(sumsPath, "utf8"));
    const template = values.template ? readFileSync(resolve(values.template), "utf8") : defaultTemplate();
    const rendered = renderFormula(version, sums, template);
    if (values.out) writeFileSync(resolve(values.out), rendered, "utf8");
    else process.stdout.write(rendered);
    return;
  }

  if (command === "tap-guard") {
    if (!values.formula) throw new Error("tap-guard requires --formula");
    const formulaPath = resolve(values.formula);
    if (!existsSync(formulaPath)) return;
    const problem = tapDowngradeProblem(readFileSync(formulaPath, "utf8"), version);
    if (problem) {
      annotate("error", "Homebrew tap downgrade refused", problem);
      process.exit(1);
    }
    return;
  }

  const options = { repo: process.env.GITHUB_REPOSITORY || REPOSITORY, token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN };
  if (command === "check-tag") {
    const sourceSha = values["source-sha"] || process.env.GITHUB_SHA;
    const allowMissing = !values["verify-attestations"];
    const tagProblems = await verifyReleaseTagCommit(version, sourceSha, { ...options, allowMissing });
    if (tagProblems.length > 0) {
      for (const problem of tagProblems) annotate("error", `v${version} tag mismatch`, problem);
      process.exit(1);
    }
    console.log(`v${version}: Git tag commit check passed (${sourceSha})`);
    return;
  }
  if (!["release", "status", "verify"].includes(command)) {
    throw new Error("usage: cli-release.mjs release|status|verify|check-dir|check-tag|render|tap-guard --version V ...");
  }
  const release = await fetchRelease(version, options);
  const sourceSha = values["source-sha"] || process.env.GITHUB_SHA;
  if (release && sourceSha) {
    const tagProblems = await verifyReleaseTagCommit(version, sourceSha, options);
    if (tagProblems.length > 0) {
      // An existing v<version> release whose Git tag points to any commit other than sourceSha must never be reused or updated.
      for (const problem of tagProblems) annotate("error", `v${version} tag mismatch`, problem);
      process.exit(1);
    }
  }
  const problems = release ? releaseProblems(version, release.sums, release.assets) : [`there is no release v${version}`];
  if (values["expected-sums-sha256"] !== undefined) {
    const expectedSumsSha = values["expected-sums-sha256"].trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSumsSha)) {
      throw new Error(
        `--expected-sums-sha256 must be a 64-char hex SHA-256 digest (got ${JSON.stringify(values["expected-sums-sha256"])})`,
      );
    }
    if (release && release.sumsSha256 !== expectedSumsSha) {
      problems.push(`SHA256SUMS on v${version} has sha256:${release.sumsSha256}, expected sha256:${expectedSumsSha}`);
    }
  }
  if (release && values["verify-attestations"] && (release.assets?.length ?? 0) > 0) {
    if (problems.length === 0) {
      const attProblems = await verifyReleaseAttestations(version, release, {
        ...options,
        sourceSha,
        expectedSumsSha256: values["expected-sums-sha256"],
      });
      if (attProblems.length > 0) {
        for (const problem of attProblems) annotate("error", `v${version} attestation verification failed`, problem);
        process.exit(1);
      }
    } else {
      // An existing release with pre-existing assets that is incomplete or mismatched must never have freshly rebuilt
      // (non-byte-identical) archives mixed into it: fail hard so an operator can resolve the partial release explicitly.
      for (const problem of problems) {
        annotate("error", `v${version} incomplete existing release`, problem);
      }
      annotate(
        "error",
        `v${version} partial release refused`,
        `Release v${version} already has ${release.assets.length} asset(s) and is incomplete; refusing to mix rebuilt archives into it.`,
      );
      process.exit(1);
    }
  }
  if (command !== "release" && problems.length === 0) {
    problems.push(...formulaProblems(version, release.sums, await fetchFormula(options)));
  }
  if ((command === "verify" || values["require-complete"]) && problems.length > 0) {
    for (const problem of problems) annotate("error", `isent CLI ${version} not fully released`, problem);
    process.exit(1);
  }
  for (const problem of problems) console.log(`isent CLI ${version}: ${problem}`);
  if (problems.length === 0) {
    console.log(
      `v${version}: the five archives match SHA256SUMS${values["verify-attestations"] ? " and their attestations verify" : ""}${
        command === "release" ? "" : `, and ${TAP} ${FORMULA} matches the canonical ${version} formula`
      }`,
    );
  }
  if (command !== "verify") {
    setOutput("complete", problems.length === 0);
    if (problems.length === 0 && release?.sumsSha256) {
      setOutput("sums_sha256", release.sumsSha256);
    }
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    annotate("error", "CLI release check failed", error.message);
    process.exit(1);
  });
}
