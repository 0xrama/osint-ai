/**
 * Shallow website link-follower for personal sites / portfolios declared or
 * discovered during research.
 *
 * Fetches the root page, then up to 5 same-origin sub-paths that look
 * identity-relevant (/about, /cv, /resume, /contact, /bio, /portfolio, …),
 * strips each to text, and concatenates. Crucially, it preserves `mailto:` and
 * `http(s)://` href values *before* stripping the HTML — the single biggest
 * leak channel on personal sites (the email lives in the `<a href>`, not the
 * visible text).
 *
 * Exposed to the synthesis / live agents as a `web_follow_site` tool: prefer it
 * over plain `web_scrape` for personal sites because it auto-expands identity
 * sub-pages. Hard limits: text/* only, 10s per request, 2 MB body cap, errors
 * swallowed. JS-rendered SPAs won't work without a headless browser.
 *
 * Every destination is untrusted: the URL comes from a scraped page, a GitHub
 * `blog` field, an X profile's `url` field, or the model's own tool call. So
 * each hop (including every redirect) is checked against a public-destination
 * policy — see `isAllowedDestination`, which validates BOTH the literal host
 * and the addresses that host resolves to. Without it, a profile pointing at
 * `http://127.0.0.1:4173/` (or at `attacker.example` with a private A record)
 * turns the audit into a request-forgery probe of the operator's own machine
 * and network.
 *
 * The policy FAILS CLOSED: a hostname that does not resolve, resolves to
 * nothing, or hits a resolver error is refused — `fetch` resolves the name
 * independently, so "my lookup failed" is not evidence that the connection will
 * fail. Resolution and the request/body share one deadline per hop, so a slow
 * resolver cannot outlive the timeout.
 *
 * Residual gap, stated rather than papered over: a rebinding host can answer
 * with a public address for the check and a private one for the connection.
 * Closing that needs the validated address pinned into the connection (or the
 * connected peer checked), which the fetch API does not expose.
 *
 * Adapted from the "deanonymizer" reference project's link-follower.
 */

import { activeRunControl, combineSignals, throwIfScanAborted } from "../runtime/run-control.ts";
import { ioConcurrency, mapPool } from "./concurrency.ts";

const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 10_000;
const MAX_EXTRA_PAGES = 5;
const MAX_TOTAL_TEXT = 20_000;
const MAX_REDIRECTS = 3;
const UA = "osint-ai/2.0 (research; site link-follower)";

// ── Destination policy ────────────────────────────────────────────────────
// Two layers, because either one alone is a sieve:
//   1. the LITERAL host (blocking loopback, LAN, cloud metadata
//      169.254.169.254, obfuscated numeric forms of those, and reserved
//      suffixes that only resolve inside a private network), and
//   2. the ADDRESSES that host resolves to, so `attacker.example` with
//      `A 192.168.1.10` is refused instead of trusted because its hostname is
//      not an IP literal.
// Layer 2 is best-effort by nature (check-then-connect), see the module header.

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  if (octets.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return (
    a === 0 || // "this" network
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local + cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 168) || // private
    (a === 192 && b === 0) || // IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast + reserved
  );
}

function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (!h.includes(":")) return false;
  if (h === "::" || h === "::1") return true; // unspecified / loopback
  // IPv4-mapped forms (::ffff:127.0.0.1 and ::ffff:7f00:1).
  if (h.startsWith("::ffff:")) {
    const tail = h.slice("::ffff:".length);
    if (tail.includes(".")) return isPrivateIpv4(tail);
    const groups = tail.split(":");
    if (groups.length === 2 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
      const hi = Number.parseInt(groups[0], 16);
      const lo = Number.parseInt(groups[1], 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return true;
  }
  return (
    /^f[cd][0-9a-f]{2}:/.test(h) || // fc00::/7 unique-local
    /^fe[89ab][0-9a-f]:/.test(h) || // fe80::/10 link-local
    /^ff[0-9a-f]{2}:/.test(h) // multicast
  );
}

/** Numeric hosts the URL parser leaves in forms whose value is ambiguous
 *  (decimal `2130706433`, octal `0177.0.0.1`, hex `0x7f.0.0.1`). They are never
 *  public identity sites; refusing them is cheaper than decoding every dialect. */
function isObfuscatedNumericHost(host: string): boolean {
  if (/^\d+$/.test(host)) return true;
  return host
    .split(".")
    .some((part) => /^0x[0-9a-f]*$/i.test(part) || /^0[0-7]+$/.test(part));
}

/** True when `raw` is an absolute http(s) URL whose LITERAL host may be
 *  contacted. Synchronous half of the policy; exported for tests and callers
 *  that only have a hostname (e.g. display filters). */
export function isLiteralDestinationAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  if (isObfuscatedNumericHost(host)) return false;
  return !isPrivateIpv4(host) && !isPrivateIpv6(host);
}

/** Resolve a hostname to the addresses a connection could use. Injectable so
 *  tests stay hermetic (no DNS) and so a caller can pin resolution. */
export type HostLookup = (hostname: string) => Promise<string[]>;

const defaultLookup: HostLookup = async (hostname) => {
  const { lookup } = await import("node:dns/promises");
  const entries = await lookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
};

/** True when `address` is a public (routable, non-internal) IP literal. */
function isPublicAddress(address: string): boolean {
  const bare = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return false;
  return !isPrivateIpv4(bare) && !isPrivateIpv6(bare);
}

function isIpLiteral(host: string): boolean {
  if (host.includes(":")) return true; // IPv6 literal
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || isObfuscatedNumericHost(host);
}

/** Full destination policy for one hop: literal host AND resolved addresses.
 *  Every resolved address must be public — a name that answers with one private
 *  record is refused rather than trusted.
 *
 *  FAILS CLOSED: a resolver error, an empty answer or an expired `deps.signal`
 *  all refuse the hop. `fetch` resolves the hostname independently, so a failed
 *  preflight is not a guarantee that the connection would fail. */
export async function isAllowedDestination(
  raw: string,
  deps: SiteFollowerDeps = {},
): Promise<boolean> {
  if (deps.signal?.aborted) return false; // hop deadline already expired
  if (!isLiteralDestinationAllowed(raw)) return false;
  const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIpLiteral(host)) return true; // already validated as a literal

  const pending = (deps.lookup ?? defaultLookup)(host).catch(() => null);
  const addresses = deps.signal
    ? await Promise.race([pending, whenAborted(deps.signal).then(() => null)])
    : await pending;
  if (!addresses || addresses.length === 0) return false; // unresolvable → refuse
  return addresses.every(isPublicAddress);
}

/** Dependency seam for the follower (tests inject a fake resolver / short
 *  timeout so the abort path is exercised without a 10-second test). */
export interface SiteFollowerDeps {
  lookup?: HostLookup;
  /** Per-hop deadline signal. Set by fetchRaw so DNS resolution, the request
   *  and the body all share one clock; supplied by tests to exercise expiry. */
  signal?: AbortSignal;
  /** Per-hop hard limit covering resolution, request AND body. Default
   *  TIMEOUT_MS. */
  timeoutMs?: number;
}

const IDENTITY_PATH_RE =
  /\/(about|cv|resume|bio|contact|me|home|portfolio|profile|info)(\.html?|\/?$)/i;

export interface FollowedSite {
  url: string;
  text: string;
}

export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

/** Minimal HTML entity decoder. */
function decodeEntities(input: string): string {
  return input
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

/**
 * Pull mailto:/http(s) hrefs BEFORE tag-stripping kills them, then strip to
 * text. Emails hiding behind `<a href="mailto:…">` survive the pass this way.
 * The rendered link block pairs each href with its VISIBLE LABEL as a
 * markdown `[label](href)` — that pairing is the anchor-rename bridge
 * signature (a link displaying the old handle that points at the new one).
 */
function extractText(html: string): string {
  // Capture the visible label of each anchor (first label per href wins).
  const labels = new Map<string, string>();
  const labelRe = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(labelRe)) {
    const href = m[1].trim();
    if (!/^(mailto:|https?:\/\/)/i.test(href) || labels.has(href)) continue;
    const label = decodeEntities(m[2])
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    if (label) labels.set(href, label);
  }

  const linkRe = /\bhref\s*=\s*["']([^"']+)["']/gi;
  const links = new Set<string>();
  for (const m of html.matchAll(linkRe)) {
    const v = m[1].trim();
    if (/^mailto:/i.test(v) || /^https?:\/\//i.test(v)) {
      links.add(v);
    }
  }

  const withoutTags = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>(?!\n)/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const stripped = decodeEntities(withoutTags)
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (links.size === 0) return stripped;
  const rendered = [...links].map((l) => {
    const label = labels.get(l);
    return label && label !== l ? `[${label}](${l})` : l;
  });
  return `${stripped}\n\nLinks found on page:\n${rendered.join("\n")}`;
}

/** Read the body under the SAME abort timer as the request that produced it.
 *  Clearing the timer at the headers would let a server keep a connection open
 *  (slow-drip or stalled body) and hold this worker indefinitely — the byte cap
 *  only bounds a body that actually arrives.
 *
 *  The read is raced against the abort signal rather than trusting the client
 *  to propagate it: a stalled body must be bounded by OUR timer, not by the
 *  transport's willingness to notice the abort. */
async function readBody(res: Response, signal: AbortSignal): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await Promise.race([res.text().catch(() => null), whenAborted(signal)]);
    return text === undefined ? null : text;
  }

  const aborted = whenAborted(signal);
  try {
    let received = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const read = await Promise.race([reader.read(), aborted]);
      if (read === undefined) {
        // Aborted mid-body: drop the connection so the socket is not held open.
        await reader.cancel().catch(() => undefined);
        return null;
      }
      if (read.done) break;
      if (read.value) {
        received += read.value.byteLength;
        chunks.push(read.value);
        if (received >= MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  } catch {
    return null;
  }
}

/** Resolves `undefined` when `signal` aborts, otherwise never. */
function whenAborted(signal: AbortSignal): Promise<undefined> {
  return new Promise<undefined>((resolve) => {
    if (signal.aborted) return resolve(undefined);
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}

async function fetchRaw(
  url: string,
  deps: SiteFollowerDeps = {},
): Promise<{ html: string; text: string } | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    // The deadline starts BEFORE the destination check: resolution is an
    // outbound lookup that can hang on a slow resolver, so it must share the
    // hop's clock rather than run unbounded ahead of it. It then spans the
    // request and the body read, and is cleared only when the hop is finished.
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? TIMEOUT_MS);
    // Each hop is one outbound request against the scan budget, and the hop's
    // signal is combined with the scan's so a cancel/deadline aborts it.
    const runControl = activeRunControl();
    const combined = combineSignals(controller.signal, runControl?.signal);
    try {
      runControl?.acquireOutbound(current);
      // Each hop is its own destination: the host the URL names AND the
      // addresses it resolves to. Redirects are followed BY HAND for this.
      if (!(await isAllowedDestination(current, { ...deps, signal: controller.signal }))) {
        return null; // includes "resolver did not answer before the deadline"
      }

      const res = await fetch(current, {
        headers: {
          "User-Agent": UA,
          Accept: "text/html,text/plain;q=0.9,*/*;q=0.1",
        },
        signal: combined.signal,
        redirect: "manual",
      }).catch((err) => {
        throwIfScanAborted(err);
        return null;
      });
      if (!res) return null;

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return null;
        try {
          current = new URL(location, current).toString();
        } catch {
          return null;
        }
        continue; // finally clears this hop's timer
      }

      if (!res.ok) return null;
      const ct = res.headers.get("content-type") ?? "";
      if (!/text\/(html|plain)/i.test(ct)) return null;

      const html = await readBody(res, controller.signal);
      return html === null ? null : { html, text: extractText(html) };
    } catch (err) {
      throwIfScanAborted(err);
      return null;
    } finally {
      combined.dispose();
      clearTimeout(timer);
    }
  }
  return null; // redirect chain longer than MAX_REDIRECTS
}

function sameOriginLinks(html: string, baseUrl: string): string[] {
  const base = new URL(baseUrl);
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["']/gi;
  const out = new Set<string>();
  for (const m of html.matchAll(hrefRe)) {
    try {
      const u = new URL(m[1], baseUrl);
      if (u.origin !== base.origin) continue;
      if (u.pathname === base.pathname) continue;
      if (
        /\.(png|jpe?g|gif|webp|svg|ico|css|js|pdf|zip|mp4|mp3)$/i.test(
          u.pathname,
        )
      )
        continue;
      u.hash = "";
      out.add(u.toString());
    } catch {
      // ignore unparseable hrefs
    }
  }
  return [...out];
}

/**
 * Fetch the page at `url`, then crawl up to MAX_EXTRA_PAGES same-origin
 * sub-paths, prioritizing identity-looking routes (/about, /cv, /resume,
 * /contact, …). Returns the concatenated text, or null if nothing reachable.
 */
export async function followWebsite(
  rawUrl: string,
  deps: SiteFollowerDeps = {},
): Promise<FollowedSite | null> {
  const url = normalizeUrl(rawUrl);
  if (!url) return null;

  const root = await fetchRaw(url, deps);
  if (!root) return null;

  const links = sameOriginLinks(root.html, url);
  // Prioritize identity-looking paths, then preserve the page's own order.
  links.sort((a, b) => {
    const aScore = IDENTITY_PATH_RE.test(a) ? 0 : 1;
    const bScore = IDENTITY_PATH_RE.test(b) ? 0 : 1;
    return aScore - bScore;
  });

  // Sub-pages are independent, so they fetch concurrently and get assembled
  // afterwards in priority order — the text budget is applied at assembly time,
  // which keeps the output byte-identical to the serial version. A root page
  // that already fills the budget skips the sub-page fetches entirely: the
  // serial version never issued them, so issuing them here would be requests
  // whose bodies are discarded on the first loop iteration.
  const subs = root.text.length >= MAX_TOTAL_TEXT ? [] : links.slice(0, MAX_EXTRA_PAGES);
  const pages = await mapPool(subs, ioConcurrency(), (sub) => fetchRaw(sub, deps).catch(() => null));

  const parts: string[] = [`=== ${url} ===\n${root.text}`];
  let total = root.text.length;
  for (let i = 0; i < subs.length; i++) {
    if (total >= MAX_TOTAL_TEXT) break;
    const r = pages[i];
    if (!r?.text) continue;
    const slice = r.text.slice(0, Math.max(0, MAX_TOTAL_TEXT - total));
    if (!slice) break;
    parts.push(`=== ${subs[i]} ===\n${slice}`);
    total += slice.length;
  }

  const text = parts.join("\n\n");
  if (text.trim().length <= 80) return null;
  return { url, text };
}
