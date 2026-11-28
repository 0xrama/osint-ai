/**
 * Shared text heuristics for identity resolution.
 *
 * These three predicates were previously copy-pasted across the sweep, the
 * GitHub pass, the Twitter pass, the identity graph and the corroboration
 * layer, each with a comment telling the reader to keep the copies in sync.
 * They had already drifted:
 *
 *   - `isContentlessEmail`'s identity-graph copy added a `[^@]{0,2}@` clause,
 *     so a short-local-part email counted as a corroboration source but
 *     silently never became a graph node.
 *   - `looksLikeRealName`'s identity-graph copy dropped the "every token
 *     equals the handle" guard, so the graph and the Twitter pass disagreed
 *     about which display names are real names.
 *
 * One definition, one behavior, no drift. This module is a leaf (it imports
 * only the handle normalizer) so every caller can use it without a cycle.
 *
 * Recognised divergence, resolved deliberately: the email rule is the strict
 * GitHub-noreply one. A mailbox with a 1–2 char local part is usually an
 * auto-generated address, but it is not *provably* contentless the way
 * `users.noreply.github.com` is — and dropping it from one layer only (the
 * graph) while keeping it in another (corroboration) was the actual bug.
 */

import { normalizeHandleKey } from "./extract.ts";

/**
 * Words that must never snowball into SEARCH SEEDS or bridge mention targets.
 *
 * Extracted "handles" like `github` (the org), `download`, `trending_repos` are
 * platform plumbing, not people — and they are POISONOUS twice over: the search
 * battery wastes queries on them, and a seed named "github" then token-matches
 * the word GitHub on every scraped page, manufacturing fake bridge edges
 * wholesale. Weakening this list requires a regression case.
 */
const RESERVED_SEED_WORD_LIST = [
  "github", "gitlab", "git", "twitter", "x", "instagram", "linkedin", "reddit",
  "telegram", "youtube", "discord", "twitch", "medium", "substack", "tiktok",
  "facebook", "threads", "mastodon", "bluesky", "bsky", "snapchat", "pinterest",
  "download", "downloads", "trending", "trending_repos", "explore", "search",
  "login", "signup", "signin", "home", "about", "contact", "blog", "docs",
  "developer", "status", "events", "universe", "help", "support", "settings",
  "notifications", "new", "org", "orgs", "com", "www", "app", "api", "mail",
];

/**
 * Membership is tested against NORMALIZED keys (separators stripped), so the set
 * has to be normalized too. It was not, and every entry containing `_` or `.`
 * was therefore unreachable — "trending_repos" could never match, because the
 * probe arrives as "trendingrepos".
 */
export const RESERVED_SEED_WORDS = new Set(RESERVED_SEED_WORD_LIST.map((w) => normalizeHandleKey(w)));

/** True when a handle is platform plumbing rather than a person's alias. */
export function isSeededHandleWord(handle: string): boolean {
  const norm = normalizeHandleKey(handle);
  return norm.length < 3 || RESERVED_SEED_WORDS.has(norm);
}

/**
 * Emails that carry no identity because machine accounts generated them.
 *
 * The NAME paired with a noreply email is still a real-identity leak, so only
 * the email drops out — never the profile it came from.
 */
export function isContentlessEmail(email: string): boolean {
  return (
    /@users\.noreply\.github\.com$/i.test(email) ||
    /@bots\.noreply\.github\.com$/i.test(email) ||
    /^dependabot\[bot\]@/i.test(email)
  );
}

/**
 * Does a display name look like a real person's name (not a handle echo)?
 * ≥2 alphabetic tokens, at least one properly capitalized, and not just the
 * handle re-spelled. "Rohan Sharma" yes; "0x crypto whale" no; "rohan" no.
 */
export function looksLikeRealName(name: string, handle: string): boolean {
  const tokens = name
    .split(/\s+/)
    .map((t) => t.replace(/[^A-Za-zÀ-ž'-]/g, ""))
    .filter((t) => t.length >= 2);
  if (tokens.length < 2) return false;
  const stem = normalizeHandleKey(handle);
  if (tokens.join("").toLowerCase() === stem) return false;
  // A company/brand name repeated per token ("Acme Acme") is a handle echo.
  if (tokens.every((t) => t.toLowerCase() === handle.toLowerCase())) return false;
  return tokens.some((t) => /^[A-ZÀ-Ž]/.test(t));
}
