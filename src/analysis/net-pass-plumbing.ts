/**
 * Shared network-pass plumbing. Callers own validation, redirect modes,
 * body caps and fallback values; outbound accounting stays at each hop.
 */

import { activeRunControl, combineSignals, throwIfScanAborted } from "../runtime/run-control.ts";

/** Clean and cap seeds, keeping the first spelling per case-insensitive key in probe order. */
export function dedupePassHandles(
  handles: Iterable<string>,
  opts: { max?: number; min?: number; accept?: (handle: string) => boolean } = {},
): string[] {
  const seen = new Map<string, string>();
  for (const raw of handles) {
    const h = String(raw ?? "").replace(/^@/, "").trim();
    if (opts.min !== undefined && h.length < opts.min) continue;
    if (opts.accept && !opts.accept(h)) continue;
    const key = h.toLowerCase();
    if (!seen.has(key)) seen.set(key, h);
  }
  const out = [...seen.values()];
  return opts.max === undefined ? out : out.slice(0, opts.max);
}

/** Meter a hop and arm its timer before DNS or fetch; call `end` in finally. */
export function beginScanHop(url: string, timeoutMs: number) {
  const runControl = activeRunControl();
  runControl?.acquireOutbound(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combined = combineSignals(controller.signal, runControl?.signal);
  return {
    hopSignal: controller.signal,
    requestSignal: combined.signal,
    end: () => {
      combined.dispose();
      clearTimeout(timer);
    },
  };
}

/** Read one metered response under the hop timeout; only non-abort failures return the fallback. */
export async function scanFetch<T>(
  url: string,
  opts: {
    ua: string;
    timeoutMs: number;
    /** Extra request headers (merged after the UA, so a `User-Agent` here wins). */
    headers?: Record<string, string>;
    /** Redirect mode; omit for the fetch default. Pass "manual" when a 3xx
     *  must stay visible instead of being followed. */
    redirect?: RequestRedirect;
    /** Value returned on any non-abort failure. */
    fallback: T;
  },
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const hop = beginScanHop(url, opts.timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": opts.ua, ...opts.headers },
      redirect: opts.redirect,
      signal: hop.requestSignal,
    });
    return await read(res);
  } catch (err) {
    throwIfScanAborted(err);
    return opts.fallback;
  } finally {
    hop.end();
  }
}

/**
 * Append a `- **Label:** value` line for every defined field, in order — the
 * shared tail of the GitHub/Twitter profile renderers.
 */
export function pushDefinedFields(lines: string[], fields: Array<[string, string | undefined]>): void {
  for (const [label, value] of fields) {
    if (value) lines.push(`- **${label}:** ${value}`);
  }
}
