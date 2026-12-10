import type { IsentError } from "@isent/isent";
import type { Context } from "./context";
import { fromIsentError } from "./errors";
import type { Output } from "./output";

/** What a followed list holds: an id, and when the API created it. */
export interface Followed {
  id: string;
  createdAt: string;
}

/** One page of a list the API serves newest first; the SDK's result shape. */
export type PageResult<T> = { data: { data: T[]; hasMore: boolean }; error: null } | { data: null; error: IsentError };

export interface FollowOptions<T extends Followed> {
  ctx: Context;
  out: Output;
  /** Time between polls, in ms; doubled after each failed poll, up to eight times. */
  interval: number;
  /** What existed when following began: never reported as new. */
  baseline: readonly T[];
  /** Reads one page, newest first, starting after the cursor. */
  page: (after: string | undefined, signal: AbortSignal) => Promise<PageResult<T>>;
  /** Called once per new item, oldest first, awaited before the next. */
  onNew: (item: T) => Promise<void> | void;
  /** Called, oldest first, for items already reported that a poll read again (to spot changes in them). */
  onSeen?: (item: T) => void;
}

/**
 * Follows a list the API serves newest first until `ctx.signal` aborts. Each poll pages back until it meets an
 * item already reported, however many pages that takes, so a burst between polls (or behind a slow `onNew`) is
 * never cut short. The whole range is read before anything is reported; a failed page drops the range, and the
 * next poll reads it again. New items are reported oldest first and each exactly once.
 *
 * An item older than the newest baseline item (by the API's clock) is never new: the baseline holds only the
 * newest few, and the older ones it leaves out must not be reported either.
 */
export async function follow<T extends Followed>(options: FollowOptions<T>): Promise<void> {
  const { ctx, out } = options;
  const seen = new Set(options.baseline.map((item) => item.id));
  const newest = options.baseline[0];
  const since = newest ? Date.parse(newest.createdAt) : undefined;
  const isNew = (item: T) => !seen.has(item.id) && (since === undefined || !(Date.parse(item.createdAt) < since));

  let failures = 0;
  while (!ctx.signal.aborted) {
    await ctx.sleep(options.interval * Math.min(2 ** failures, 8), ctx.signal);
    if (ctx.signal.aborted) break;
    const range = await readRange(options.page, ctx.signal, seen, since);
    if ("error" in range) {
      if (range.error.name === "aborted") break;
      const cli = fromIsentError(range.error);
      if (cli.exitCode !== 4 && range.error.name !== "rate_limit_exceeded") throw cli;
      failures++;
      out.warn(`${range.error.message} Retrying…`);
      continue;
    }
    failures = 0;
    // Oldest first, in the order they happened. Each is marked seen as it is reported, so none goes twice.
    for (const item of range.items.reverse()) {
      if (ctx.signal.aborted) break;
      if (seen.has(item.id)) {
        options.onSeen?.(item);
        continue;
      }
      if (!isNew(item)) continue;
      seen.add(item.id);
      await options.onNew(item);
    }
  }
}

/**
 * Reads newest first until a page holds an item in `seen` or one older than `since` (that page is kept whole), or
 * the list ends. Returns every item read, newest first, or the error of the first page that failed.
 */
async function readRange<T extends Followed>(
  page: FollowOptions<T>["page"],
  signal: AbortSignal,
  seen: ReadonlySet<string>,
  since: number | undefined,
): Promise<{ items: T[] } | { error: IsentError }> {
  const items: T[] = [];
  let after: string | undefined;
  for (;;) {
    const result = await page(after, signal);
    if (result.error) return { error: result.error };
    const data = result.data.data;
    items.push(...data);
    const reached = data.some((item) => seen.has(item.id) || (since !== undefined && Date.parse(item.createdAt) < since));
    if (reached || !result.data.hasMore || data.length === 0) return { items };
    after = data.at(-1)?.id;
  }
}
