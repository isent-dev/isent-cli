// Live smoke test of the CLI against the real API, with the built CLI (run `bun run build` first).
//
//   export ISENT_API_KEY=is_test_... ISENT_SMOKE_FROM="Smoke <smoke@your-verified-domain>"
//   bun run smoke
//
// Runs `isent send` once, again with the same --idempotency-key (the API must answer with the same email), then
// `isent emails get`, all with --json. Exits non-zero on any failure; skips (exit 0) when ISENT_API_KEY is not set.
// Only is_test_ keys are accepted. ISENT_BASE_URL points it at another API; with ISENT_SMOKE_MOCK=1 (a mock such as
// Prism, which answers with example data) it checks only that every command succeeds. ISENT_CLI_BIN runs another
// `isent` executable (a standalone binary, or the CLI installed from npm) instead of dist/cli.js.
class SmokeFailure extends Error {}

function fail(message) {
  throw new SmokeFailure(message);
}

function trimAsciiWsp(s) {
  let start = 0;
  let end = s.length;
  while (start < end && (s[start] === " " || s[start] === "\t")) start++;
  while (end > start && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return s.slice(start, end);
}

const ATEXT_PUNCT = "!#$%&'*+/=?^_`{|}~-";

function isAlnumCode(c) {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
}

function isAtextChar(ch) {
  return isAlnumCode(ch.charCodeAt(0)) || ATEXT_PUNCT.includes(ch);
}

function isValidDomainLabel(label) {
  if (label.length === 0) return false;
  if (!isAlnumCode(label.charCodeAt(0)) || !isAlnumCode(label.charCodeAt(label.length - 1))) return false;
  for (let i = 1; i < label.length - 1; i++) {
    const c = label.charCodeAt(i);
    if (!isAlnumCode(c) && c !== 0x2d) return false;
  }
  return true;
}

function unescapeQuotedInner(inner) {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      out += inner[++i];
    } else {
      out += inner[i];
    }
  }
  return out;
}

function stripMailboxComments(raw) {
  let depth = 0;
  let inQuotes = false;
  let inLiteral = false;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (depth > 0) {
      if (ch === "\\") {
        if (i + 1 >= raw.length) return null;
        i++;
      } else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) out += " ";
      }
    } else if (inQuotes) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 >= raw.length) return null;
        out += raw[++i];
      } else if (ch === '"') inQuotes = false;
    } else if (inLiteral) {
      if (ch === "[") return null;
      out += ch;
      if (ch === "\\") {
        if (i + 1 >= raw.length) return null;
        out += raw[++i];
      } else if (ch === "]") inLiteral = false;
    } else if (ch === "(") {
      depth = 1;
    } else if (ch === ")" || ch === "]") {
      return null;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === "[") inLiteral = true;
      out += ch;
    }
  }
  return depth === 0 && !inQuotes && !inLiteral ? trimAsciiWsp(out) : null;
}

function unfoldMailboxFws(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let out = "";
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const code = ch.charCodeAt(0);
    if (ch === "\r") {
      if (escaped || i + 2 >= raw.length || raw[i + 1] !== "\n" || (raw[i + 2] !== " " && raw[i + 2] !== "\t")) return null;
      i++;
      continue;
    }
    if (ch === "\n" || (code < 32 && ch !== "\t") || code >= 127) return null;
    out += ch;
    escaped = !escaped && ch === "\\";
  }
  return out;
}

function readQuotedToken(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      if (i + 1 >= text.length) return -1;
      i++;
    } else if (ch === '"') {
      return i + 1;
    }
  }
  return -1;
}

function readBracketLiteral(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "[") return -1;
    if (ch === "\\") {
      if (i + 1 >= text.length) return -1;
      i++;
    } else if (ch === "]") {
      return i + 1;
    }
  }
  return -1;
}

function normalizeDomainLiteral(rawDomain) {
  if (rawDomain.length < 3 || !rawDomain.startsWith("[") || !rawDomain.endsWith("]")) return null;
  let out = "";
  for (let i = 1; i < rawDomain.length - 1; i++) {
    const ch = rawDomain[i];
    if (ch === "[" || ch === "]") return null;
    if (ch === "\\") {
      if (i + 1 >= rawDomain.length - 1) return null;
      const esc = rawDomain[++i];
      const code = esc.charCodeAt(0);
      if (esc !== "\t" && (code < 0x20 || code > 0x7e)) return null;
      out += esc === " " || esc === "\t" || esc === "[" || esc === "]" || esc === "\\" ? `\\${esc}` : esc;
    } else if (ch !== " " && ch !== "\t") {
      const code = ch.charCodeAt(0);
      if (code < 0x21 || code > 0x7e) return null;
      out += ch;
    }
  }
  return out ? `[${out}]` : null;
}

function parseDomainSpec(raw) {
  const trimmed = trimAsciiWsp(raw);
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const end = readBracketLiteral(trimmed, 0);
    if (end !== trimmed.length) return null;
    return normalizeDomainLiteral(trimmed);
  }
  const labels = trimmed.split(".");
  const cleanLabels = [];
  for (const rawLabel of labels) {
    const label = trimAsciiWsp(rawLabel);
    if (!isValidDomainLabel(label)) return null;
    cleanLabels.push(label);
  }
  return cleanLabels.join(".");
}

function isValidDisplayName(raw) {
  const s = trimAsciiWsp(raw);
  if (!s) return true;
  let i = 0;
  let sawFirstWord = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === " " || ch === "\t") {
      i++;
    } else if (ch === '"') {
      const end = readQuotedToken(s, i);
      if (end < 0) return false;
      sawFirstWord = true;
      i = end;
    } else if (isAtextChar(ch)) {
      sawFirstWord = true;
      while (i < s.length && isAtextChar(s[i])) i++;
    } else if (ch === "." && sawFirstWord) {
      i++;
    } else {
      return false;
    }
  }
  return sawFirstWord;
}

function splitRouteHopsLinear(routeBody) {
  const hops = [];
  let start = 0;
  for (let i = 0; i < routeBody.length; i++) {
    const ch = routeBody[i];
    if (ch === "[") {
      const end = readBracketLiteral(routeBody, i);
      if (end < 0) return null;
      i = end - 1;
    } else if (ch === ",") {
      hops.push(routeBody.slice(start, i));
      start = i + 1;
    }
  }
  hops.push(routeBody.slice(start));
  return hops;
}

function stripObsRouteLinear(angleInner) {
  let i = 0;
  while (i < angleInner.length && (angleInner[i] === " " || angleInner[i] === "\t" || angleInner[i] === ",")) i++;
  if (i >= angleInner.length || angleInner[i] !== "@") return angleInner;
  let colonIdx = -1;
  for (let j = i; j < angleInner.length; j++) {
    const ch = angleInner[j];
    if (ch === '"') {
      const end = readQuotedToken(angleInner, j);
      if (end < 0) return "";
      j = end - 1;
    } else if (ch === "[") {
      const end = readBracketLiteral(angleInner, j);
      if (end < 0) return "";
      j = end - 1;
    } else if (ch === ":") {
      colonIdx = j;
      break;
    }
  }
  if (colonIdx < 0) return "";
  const hops = splitRouteHopsLinear(angleInner.slice(0, colonIdx));
  if (!hops) return "";
  let sawHop = false;
  for (const rawHop of hops) {
    const hop = trimAsciiWsp(rawHop);
    if (!hop) continue;
    if (!hop.startsWith("@")) return "";
    if (!parseDomainSpec(hop.slice(1))) return "";
    sawHop = true;
  }
  return sawHop ? angleInner.slice(colonIdx + 1) : "";
}

function parseAddrSpecLinear(addrSpec) {
  let atIdx = -1;
  for (let i = 0; i < addrSpec.length; i++) {
    const ch = addrSpec[i];
    if (ch === '"') {
      const end = readQuotedToken(addrSpec, i);
      if (end < 0) return "";
      i = end - 1;
    } else if (ch === "[") {
      const end = readBracketLiteral(addrSpec, i);
      if (end < 0) return "";
      i = end - 1;
    } else if (ch === "@" || ch === "," || ch === ";" || ch === "<" || ch === ">") {
      if (ch !== "@" || atIdx >= 0) return "";
      atIdx = i;
    }
  }
  if (atIdx <= 0 || atIdx >= addrSpec.length - 1) return "";
  const rawLocal = trimAsciiWsp(addrSpec.slice(0, atIdx));
  const domainVal = parseDomainSpec(addrSpec.slice(atIdx + 1));
  if (!rawLocal || !domainVal) return "";

  const words = [];
  let i = 0;
  let expectWord = true;
  while (i < rawLocal.length) {
    while (i < rawLocal.length && (rawLocal[i] === " " || rawLocal[i] === "\t")) i++;
    if (i >= rawLocal.length) break;
    if (expectWord) {
      if (rawLocal[i] === '"') {
        const end = readQuotedToken(rawLocal, i);
        if (end < 0) return "";
        words.push(unescapeQuotedInner(rawLocal.slice(i + 1, end - 1)));
        i = end;
      } else if (isAtextChar(rawLocal[i])) {
        const start = i;
        while (i < rawLocal.length && isAtextChar(rawLocal[i])) i++;
        words.push(rawLocal.slice(start, i));
      } else {
        return "";
      }
      expectWord = false;
    } else {
      if (rawLocal[i] !== ".") return "";
      i++;
      expectWord = true;
    }
  }
  if (expectWord || words.length === 0) return "";
  return `${words.join(".").toLowerCase()}@${domainVal.toLowerCase()}`;
}

export function extractMailbox(raw) {
  const unfolded = unfoldMailboxFws(raw);
  if (!unfolded) return "";
  const cleaned = stripMailboxComments(unfolded);
  if (!cleaned) return "";
  let ltIdx = -1;
  let gtIdx = -1;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '"') {
      const end = readQuotedToken(cleaned, i);
      if (end < 0) return "";
      i = end - 1;
    } else if (ch === "[") {
      const end = readBracketLiteral(cleaned, i);
      if (end < 0) return "";
      i = end - 1;
    } else if (ch === "<") {
      if (ltIdx >= 0 || gtIdx >= 0) return "";
      ltIdx = i;
    } else if (ch === ">") {
      if (ltIdx < 0 || gtIdx >= 0) return "";
      gtIdx = i;
    }
  }
  let addrSpec = "";
  if (ltIdx >= 0 || gtIdx >= 0) {
    if (ltIdx < 0 || gtIdx !== cleaned.length - 1) return "";
    if (!isValidDisplayName(cleaned.slice(0, ltIdx))) return "";
    addrSpec = stripObsRouteLinear(cleaned.slice(ltIdx + 1, gtIdx));
  } else {
    addrSpec = cleaned;
  }
  return addrSpec ? parseAddrSpecLinear(addrSpec) : "";
}

let cleanupDir = null;
let rmDir = null;

export function hasExpectedRecipient(recipients, to) {
  const expectedMailbox = extractMailbox(to);
  if (!expectedMailbox || !Array.isArray(recipients) || recipients.length === 0) return false;
  let matched = false;
  for (const address of recipients) {
    if (typeof address !== "string") return false;
    const parsed = extractMailbox(address);
    if (!parsed) return false;
    if (parsed === expectedMailbox) matched = true;
  }
  return matched;
}

try {
  const [{ spawnSync }, { mkdtempSync, rmSync }, { tmpdir }, { dirname, join }, { fileURLToPath, pathToFileURL }] = await Promise.all([
    import("node:child_process"),
    import("node:fs"),
    import("node:os"),
    import("node:path"),
    import("node:url"),
  ]);
  if (import.meta.main || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
    rmDir = rmSync;
    const key = process.env.ISENT_API_KEY;
    if (!key) {
      console.log("smoke: ISENT_API_KEY is not set; skipping the live smoke test.");
    } else {
      if (!key.startsWith("is_test_")) fail("ISENT_API_KEY must be an is_test_ key; the smoke test never uses live keys.");
      const from = process.env.ISENT_SMOKE_FROM;
      if (!from) fail("ISENT_SMOKE_FROM is not set: a sender on a verified domain, e.g. Smoke <smoke@mail.example.com>.");
      const to = process.env.ISENT_SMOKE_TO || from;
      const mock = process.env.ISENT_SMOKE_MOCK === "1";

      const cli = process.env.ISENT_CLI_BIN
        ? [process.env.ISENT_CLI_BIN]
        : [process.execPath, join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js")];
      // A fresh config directory and the file credential store: the key comes from ISENT_API_KEY, never a keychain.
      cleanupDir = mkdtempSync(join(tmpdir(), "isent-cli-smoke-"));
      const env = { ...process.env, ISENT_CONFIG_DIR: cleanupDir, ISENT_CREDENTIAL_STORE: "file", NO_COLOR: "1" };

      /** Runs `isent <args> --json`; returns the parsed stdout, or the parsed error with the exit code. */
      const isent = (...args) => {
        const run = spawnSync(cli[0], [...cli.slice(1), ...args, "--json"], { env, encoding: "utf8", timeout: 60_000 });
        if (run.error) fail("could not start the isent CLI.");
        if (run.status === 0) {
          try {
            return { data: JSON.parse(run.stdout) };
          } catch {
            fail("isent printed invalid JSON on stdout.");
          }
        }
        try {
          return { code: run.status, error: JSON.parse(run.stderr).error };
        } catch {
          return { code: run.status, error: { name: "unknown_error" } };
        }
      };

      const check = (what, result) => {
        if (result.error) fail(`${what} failed.`);
        return result.data;
      };

      const stamp = new Date().toISOString();
      const subject = `isent CLI smoke ${stamp}`;
      const send = [
        "send",
        ...["--from", from, "--to", to, "--subject", subject],
        ...["--text", `Sent by the isent CLI smoke test at ${stamp}.`, "--tag", "source=sdk-smoke"],
        ...["--idempotency-key", `smoke-cli-${stamp}`],
      ];

      const sent = check("isent send", isent(...send));
      if (!sent || typeof sent.id !== "string" || !sent.id) fail("isent send printed no id.");
      console.log("smoke: sent email");

      const replay = check("the replay", isent(...send));
      if (!mock && replay?.id !== sent.id) fail("the replay returned a different email id.");
      console.log("smoke: replay returned the same email");

      let result;
      for (let attempt = 0; attempt < 10; attempt++) {
        result = isent("emails", "get", sent.id);
        if (result.error?.name !== "not_found") break;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const email = check("isent emails get", result);
      if (!mock && email?.id !== sent.id) fail("isent emails get returned a different email id.");
      if (!mock && email?.subject !== subject) fail("isent emails get returned a different subject.");
      if (!mock && !hasExpectedRecipient(email?.to, to)) {
        fail("isent emails get did not include the expected recipient.");
      }
      console.log("smoke: read back email");
      console.log("smoke: ok");
    }
  }
} catch (error) {
  console.error(`smoke: FAIL ${error instanceof SmokeFailure ? error.message : "smoke CLI call failed."}`);
  process.exitCode = 1;
} finally {
  if (cleanupDir && rmDir) {
    try {
      rmDir(cleanupDir, { recursive: true, force: true });
    } catch {
      if (!process.exitCode) {
        console.error("smoke: FAIL smoke cleanup failed.");
        process.exitCode = 1;
      }
    }
  }
}
