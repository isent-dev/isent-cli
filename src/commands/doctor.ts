import type { Domain } from "@isent/isent";
import type { Command } from "../command";
import { maskKey } from "../credentials";
import { CliError, EXIT, fromIsentError } from "../errors";
import { apiClient, explainExpiredKey, findSession, type Session } from "../session";
import { apiBaseUrl } from "../urls";
import { VERSION } from "../version";
import { STORE_LABEL } from "./auth";

type Status = "ok" | "warn" | "fail";

interface Check {
  name: string;
  status: Status;
  detail: string;
  /** What to do about a warn or fail. */
  fix?: string;
}

/** Seconds of clock difference that start to matter: webhook signatures allow 5 minutes. */
const SKEW_WARN = 30;
const SKEW_FAIL = 300;

export const doctor: Command = {
  name: "doctor",
  summary: "Check the key, the API, your clock and your domains' DNS.",
  details: "Exits 1 when a check fails. Domains that are not verified yet are checked again (domains verify).",
  async run({ ctx, out, flags }) {
    const checks: Check[] = [];
    const base = apiBaseUrl(ctx);
    const add = (check: Check) => {
      checks.push(check);
      // JSON mode prints one object with every check at the end.
      if (out.json) return;
      {
        const mark = check.status === "ok" ? out.c.green("✓") : check.status === "warn" ? out.c.yellow("!") : out.c.red("✗");
        out.line(`${mark} ${check.name.padEnd(12)} ${check.detail}`);
        if (check.fix) out.line(`  ${"".padEnd(12)} ${out.c.dim(check.fix)}`);
      }
    };
    if (!out.json) out.line(out.c.dim(`isent-cli ${VERSION}, ${base}`));

    // The API, without a key: any HTTP answer means it is reachable, and its Date header shows the clock skew.
    let reachable = false;
    const started = ctx.now();
    try {
      const response = await ctx.fetch(`${base}/domains`, { headers: { accept: "application/json" }, signal: ctx.signal });
      const ended = ctx.now();
      await response.body?.cancel().catch(() => {});
      reachable = true;
      add({ name: "API", status: "ok", detail: `reachable (${ended - started} ms)` });
      const date = response.headers.get("date");
      if (date && Number.isFinite(Date.parse(date))) {
        // Date has whole seconds; compare with the middle of the request.
        const skew = Math.round(((started + ended) / 2 - Date.parse(date)) / 1000);
        const size = Math.abs(skew);
        const detail = size <= 1 ? "in sync with the API" : `${size} s ${skew > 0 ? "ahead of" : "behind"} the API`;
        add({
          name: "Clock",
          status: size >= SKEW_FAIL ? "fail" : size >= SKEW_WARN ? "warn" : "ok",
          detail,
          ...(size >= SKEW_WARN && { fix: "Turn on automatic time sync: webhook signatures and scheduled sends depend on it." }),
        });
      } else {
        add({ name: "Clock", status: "warn", detail: "the API sent no Date header to compare with" });
      }
    } catch (error) {
      add({
        name: "API",
        status: "fail",
        detail: `cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`,
        fix: "Check your connection, proxy or ISENT_BASE_URL.",
      });
    }

    let session: Session | null = null;
    let refused: CliError | null = null;
    try {
      session = await findSession(ctx, flags);
    } catch (error) {
      // The stored key belongs to another API than ISENT_BASE_URL: a failed check, not a crash.
      if (!(error instanceof CliError) || error.code !== "api_origin_mismatch") throw error;
      refused = error;
    }
    if (refused) {
      add({ name: "API key", status: "fail", detail: refused.message, fix: refused.hint });
    } else if (!session) {
      add({ name: "API key", status: "fail", detail: "none", fix: "Run `isent login`, or set ISENT_API_KEY." });
    } else if (reachable) {
      const isent = apiClient(ctx, session.key);
      const where = STORE_LABEL[session.source];
      const listed = await isent.domains.list({ signal: ctx.signal });
      let domains: Domain[] | null = null;
      if (!listed.error) {
        add({ name: "API key", status: "ok", detail: `${maskKey(session.key)} (full_access), from ${where}` });
        domains = listed.data.data;
      } else if (listed.error.name === "restricted_api_key") {
        add({
          name: "API key",
          status: "warn",
          detail: `${maskKey(session.key)} can only send (sending_access), from ${where}`,
          fix: "Domain checks need a full_access key.",
        });
      } else {
        // A `login --web` key past its expiry: say it expired, not that it is invalid.
        const expired = await explainExpiredKey(ctx, flags, fromIsentError(listed.error));
        add(
          expired instanceof CliError && expired.message !== listed.error.message
            ? { name: "API key", status: "fail", detail: expired.message, fix: expired.hint }
            : {
                name: "API key",
                status: "fail",
                detail: `${listed.error.name}: ${listed.error.message}`,
                fix: listed.error.name === "invalid_api_key" ? "Run `isent login` with a valid key." : undefined,
              },
        );
      }

      if (domains && domains.length === 0) {
        add({ name: "Domains", status: "warn", detail: "none yet", fix: "Add one to send from: isent domains add <name>" });
      }
      for (const domain of domains ?? []) {
        let current: Domain = domain;
        if (domain.status !== "verified") {
          const verified = await isent.domains.verify(domain.id, { signal: ctx.signal });
          if (verified.error) {
            add({ name: domain.name, status: "fail", detail: `could not check: ${verified.error.message}` });
            continue;
          }
          current = verified.data;
        }
        if (current.status === "verified") {
          add({ name: current.name, status: "ok", detail: "verified" });
          continue;
        }
        let records = current.records;
        if (!records) {
          const full = await isent.domains.get(current.id, { signal: ctx.signal });
          records = full.data?.records;
        }
        const missing = (records ?? [])
          .filter((r) => r.required && r.status !== "verified")
          .map((r) => `${r.record} (${r.type} ${r.name})`);
        add({
          name: current.name,
          status: current.status === "failed" ? "fail" : "warn",
          detail: `${current.status}${missing.length ? `: ${missing.join(", ")} not found yet` : ""}`,
          fix: `See the records: isent domains get ${current.id}`,
        });
      }
    }

    const failed = checks.filter((c) => c.status === "fail").length;
    if (out.json) out.result({ ok: failed === 0, checks }, () => {});
    if (failed) throw new CliError(`${failed} check${failed === 1 ? "" : "s"} failed.`, { exitCode: EXIT.failure, name: "doctor" });
    const warnings = checks.filter((c) => c.status === "warn").length;
    if (!out.json)
      out.line(warnings ? out.c.yellow(`No failures, ${warnings} warning${warnings === 1 ? "" : "s"}.`) : out.c.green("All good."));
  },
};
