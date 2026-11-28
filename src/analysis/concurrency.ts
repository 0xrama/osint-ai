/**
 * Bounded-concurrency helper for the deterministic passes.
 *
 * Every network pass in this project walks a list of independent items (search
 * queries, scrape candidates, GitHub logins, CDX queries, personal-site
 * sub-pages). Awaiting them one at a time made wall clock the sum of every
 * round-trip; these passes are I/O-bound, so the only cost of concurrency is
 * politeness toward the remote service.
 *
 * Deliberately tiny: no queue library, no scheduler, no cancellation tokens.
 * `limit` is the sole knob, callers own their own error handling (the passes
 * wrap each item in try/catch and degrade to a default), and results come back
 * in INPUT ORDER so a caller can zip them without bookkeeping.
 *
 * Not for ordered cursors: paginated fetches whose next request depends on the
 * previous response (Arctic Shift / PullPush pagination) must stay sequential.
 */

/** Default fan-out for outbound HTTP. Chosen to stay under Firecrawl's
 *  self-hosted worker count while still collapsing a serial sweep to minutes. */
export const DEFAULT_IO_CONCURRENCY = 4;

/** Resolve the effective limit: env override, clamped to a sane 1..16. */
export function ioConcurrency(defaultLimit = DEFAULT_IO_CONCURRENCY): number {
  const raw = Number(process.env.OSINT_IO_CONCURRENCY);
  const n = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : defaultLimit;
  return Math.min(Math.max(n, 1), 16);
}

/**
 * Map `fn` over `items` with at most `limit` in flight, preserving input order.
 *
 * `fn` must not throw for a per-item failure — wrap it. A throwing `fn` rejects
 * the whole call, which is exactly the resilience trap AGENTS.md warns about;
 * every call site in this repo catches internally.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const n = items.length;
  const results = new Array<R>(n);
  if (n === 0) return results;
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, n));

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= n) return;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}
