/**
 * Deterministic relevance ranking for the deep-analysis sub-agent buckets.
 *
 * The multi-agent pipeline used to blow up on big accounts because every
 * unmatched item was copied into every domain bucket (the "fanout"), and each
 * bucket then churned through many sequential LLM chunks. This module is the
 * deterministic countermeasure (same philosophy as extract.ts / web-sweep.ts):
 * score every item by how much identity signal it likely carries, sort each
 * domain bucket by that score, and keep only the top N — so a 7,000-item
 * history costs ~1 LLM chunk per domain instead of dozens.
 *
 * Signal hierarchy (highest first):
 *   direct identifier regex hit  — an item that literally contains an email or
 *                                  a cross-platform profile URL; the strongest
 *                                  possible lead (reuses extract.ts patterns).
 *   keyword newsworthiness       — rare, high-intent phrases ("my real name",
 *                                  "years old", "i work at") outrank common
 *                                  noise words ("job", "work") via an IDF-like
 *                                  weight derived from each domain's keyword
 *                                  list.
 *   deleted/removed              — deleted content is often the most revealing.
 *   subreddit + domain affinity  — membership in a domain's target subs.
 *   recency                      — newer items reflect current identity.
 *   historical slab              — the bucket's oldest items are pinned past
 *                                  the floor and the cut (see
 *                                  rankAndCapBucket) because deep-history
 *                                  crumbs — hometown, school, first employer —
 *                                  are old by definition.
 *
 * Items below a minimum signal floor (very short + one common-keyword hit +
 * nothing else) are dropped even when the bucket is under the cap.
 */

import type { FilteredItem } from "../types.ts";
import { extractSocialHandles, normalizeHandleKey } from "./extract.ts";

// ── Scoring weights ───────────────────────────────────────────────────────

const W_DIRECT_IDENTIFIER = 40;
const W_DELETED = 25;
const W_SUBREDDIT = 15;
const W_RECENCY_MAX = 15;
const W_KEYWORD_CAP = 30;

/** Drop an item entirely when it can't beat this floor (see shouldKeep). */
export const MIN_SIGNAL_SCORE = 14;

/**
 * Default per-domain item cap. Deliberately aligned with
 * MAX_ITEMS_PER_AGENT_CHUNK (180) in deep-analysis.ts: a value larger than the
 * chunk size would force a 180+rest split on every full bucket, which costs an
 * extra sub-agent cold start per chunk plus a consolidation call — the LLM-cost
 * amplification this cap exists to prevent. deep-analysis.test.ts asserts the
 * cap and the prompt-character budget agree. Override with
 * DEEP_MAX_ITEMS_PER_DOMAIN.
 */
export const DEFAULT_MAX_ITEMS_PER_DOMAIN = 180;

/** Hard ceiling on the historical slab: how many of a bucket's OLDEST items are
 *  pinned past the relevance floor and the cut line (scaled down for small
 *  caps, see rankAndCapBucket). Small on purpose — the slab is insurance that
 *  deep history is not erased by recency, not a second per-domain budget. */
export const HISTORICAL_PIN_BUDGET = 8;

export function maxItemsPerDomain(): number {
  const raw = Number(process.env.DEEP_MAX_ITEMS_PER_DOMAIN);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_ITEMS_PER_DOMAIN;
}

/**
 * DEEP_EXHAUSTIVE=1 restores the old unbounded coverage: no per-domain cap and
 * no signal floor. Exists for the rare case where the operator accepts a long
 * scan in exchange for sending every surviving item to the sub-agents.
 */
export function isExhaustive(): boolean {
  const v = process.env.DEEP_EXHAUSTIVE?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// ── Direct-identifier patterns ─────────────────────────────────────────────
// The email shape is scored here; profile handles are detected by THE
// extractor (extract.ts), not by a private copy of its patterns — a private
// copy silently drifts (it missed every scheme-less URL and labelled @handle
// until this was unified), and a corpus item saying "my github is
// github.com/x" is exactly the high-signal item the boost exists for.

const SCORE_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function hasDirectIdentifier(text: string): boolean {
  return SCORE_EMAIL_RE.test(text) || extractSocialHandles(text).length > 0;
}

// ── Keyword newsworthiness (IDF-like weighting over the domain's own list) ──

export interface KeywordWeight {
  kw: string;
  weight: number;
}

/**
 * Turn a domain's hand-written keyword list into (keyword, weight) pairs.
 *
 * This used to compute an IDF term over the list itself, which was a no-op
 * dressed up as corpus statistics: the lists are hand-authored and every entry
 * occurs exactly once, so `log(total / count)` was `log(1)` for every keyword
 * and contributed nothing but the illusion of tuning. What actually
 * differentiates keywords is length: multi-word phrases are inherently more
 * specific than single generic words, so "my real name" must outrank "work".
 */
export function buildKeywordWeights(keywords: string[]): KeywordWeight[] {
  const seen = new Set<string>();
  const out: KeywordWeight[] = [];
  for (const raw of keywords) {
    const kw = raw.toLowerCase().trim();
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push({ kw, weight: 4 + (kw.includes(" ") ? 6 : 0) });
  }
  // Longest/most specific first so the substring scan hits specific phrases
  // before their single-word components.
  return out.sort((a, b) => b.kw.length - a.kw.length);
}

// ── Public scoring API ────────────────────────────────────────────────────

export interface RankContext {
  /** Domain keyword weights (buildKeywordWeights output). */
  keywordWeights: KeywordWeight[];
  /** Domain target subreddits (lowercased). */
  subreddits: string[];
  /** Lowercased handle keys (normalizeHandleKey) of the audited username and
   *  any ground-truth handles from the deterministic passes — items that name
   *  these get a direct-identifier-style boost. */
  knownHandleKeys: string[];
}

export function scoreItem(item: FilteredItem, ctx: RankContext): number {
  const body = item.body ?? "";
  const title = item.title ?? "";
  const text = `${body} ${title}`.toLowerCase();
  let score = 0;

  if (hasDirectIdentifier(text)) score += W_DIRECT_IDENTIFIER;
  if (item.is_deleted || item.is_removed) score += W_DELETED;

  const sub = item.subreddit.toLowerCase();
  if (ctx.subreddits.some((s) => sub === s || sub.includes(s))) score += W_SUBREDDIT;

  let kwScore = 0;
  for (const { kw, weight } of ctx.keywordWeights) {
    if (text.includes(kw)) {
      kwScore += weight;
      if (kwScore >= W_KEYWORD_CAP) { kwScore = W_KEYWORD_CAP; break; }
    }
  }
  score += kwScore;

  // Known-handle mention (the audited username / ground-truth handles appear
  // verbatim in the text) — strong cross-reference signal even without a URL.
  // Length guard >= 4: a 3-char key ("pix") substring-matches half of English.
  if (ctx.knownHandleKeys.some((k) => k.length >= 4 && text.includes(k))) {
    score += W_DIRECT_IDENTIFIER;
  }

  // Recency: full marks for <90 days, linear decay to 0 at 5 years.
  const ageMs = Date.now() - item.created_utc * 1000;
  const ageDays = ageMs / 86_400_000;
  if (ageDays <= 90) score += W_RECENCY_MAX;
  else {
    const frac = Math.max(0, 1 - (ageDays - 90) / (5 * 365 - 90));
    score += Math.round(frac * W_RECENCY_MAX);
  }

  return score;
}

/**
 * Sort a domain bucket by relevance and keep at most `cap` items. Deleted
 * items are never dropped by the cap (they float to the top via W_DELETED and
 * are pinned ahead of the cut line). Also drops items under MIN_SIGNAL_SCORE.
 * Returns the surviving items plus a per-domain drop count for logging.
 */
export function rankAndCapBucket(
  items: FilteredItem[],
  ctx: RankContext,
  cap: number,
): { kept: FilteredItem[]; droppedByCap: number; droppedByFloor: number } {
  // Exhaustive mode: no floor, no cap — the pre-ranking behavior.
  if (isExhaustive()) {
    return {
      kept: [...items].sort((a, b) => b.created_utc - a.created_utc),
      droppedByCap: 0,
      droppedByFloor: 0,
    };
  }

  const scored = items.map((item) => ({ item, score: scoreItem(item, ctx) }));

  const floorKept = scored.filter(({ item, score }) => {
    if (item.is_deleted || item.is_removed) return true; // never floor-drop deleted
    return score >= MIN_SIGNAL_SCORE;
  });

  floorKept.sort((a, b) => b.score - a.score || b.item.created_utc - a.item.created_utc);

  // ── Historical slab ────────────────────────────────────────────────────
  // Recency is worth W_RECENCY_MAX (15) and the floor is MIN_SIGNAL_SCORE (14),
  // so an item older than ~5 years starts at zero recency and needs a keyword,
  // subreddit or identifier hit to survive at all. That is backwards for this
  // tool: "I grew up in X" / "class of 2013" / "my first job at Y" are the
  // crumbs that pin a person, and they are by definition OLD. Ranking by
  // score alone therefore rewrites a 7-year history into "what they said last
  // quarter". So the oldest items of every bucket get a bounded pin, exactly
  // like the deleted pin below: pinned ahead of the floor and the cut, without
  // growing the cap (and therefore without growing the prompt).
  const historyPins = Math.max(1, Math.min(HISTORICAL_PIN_BUDGET, Math.floor(cap / 18)));
  const historical = items
    .filter((item) => !(item.is_deleted || item.is_removed))
    .sort((a, b) => a.created_utc - b.created_utc || a.id.localeCompare(b.id))
    .slice(0, historyPins);
  // Object identity, not id: the pinned slab is a subset of `items`, and a
  // duplicated id must not silently evict its sibling from the rest.
  const historicalSet = new Set(historical);
  const rescuedByFloor = scored.filter(
    ({ item, score }) =>
      !(item.is_deleted || item.is_removed) &&
      score < MIN_SIGNAL_SCORE &&
      historicalSet.has(item),
  ).length;

  // Pin deleted items — but BOUND the pin. An account that mass-deleted
  // thousands of items (PowerDeleteSuite-style) must not put all of them in
  // every bucket; that would resurrect the multi-chunk blowup the cap exists
  // to kill. Rank deleted items among themselves (identifier-bearing ones win
  // via their +40 identifier boost on top of +25 deleted) and pin at most
  // `cap` of them; the rest count against the cap like any other item.
  const deleted = floorKept.filter(({ item }) => item.is_deleted || item.is_removed);
  const rest = floorKept.filter(
    ({ item }) => !(item.is_deleted || item.is_removed) && !historicalSet.has(item),
  );
  const pinnedDeleted = deleted.slice(0, cap);
  const unpinnedDeleted = deleted.slice(cap);
  const roomAfterDeleted = Math.max(0, cap - pinnedDeleted.length);
  const pinnedHistory = historical.slice(0, roomAfterDeleted);
  const roomForRest = Math.max(0, roomAfterDeleted - pinnedHistory.length);
  const kept = [...pinnedDeleted.map(({ item }) => item), ...pinnedHistory, ...rest.slice(0, roomForRest).map(({ item }) => item)];
  // Both counts stay disjoint and sum to the dropped total, so a rescued
  // historical item is never reported as a low-signal drop.
  const droppedByFloor = scored.length - floorKept.length - rescuedByFloor;
  const droppedByCap = scored.length - kept.length - droppedByFloor;
  if (unpinnedDeleted.length > 0) {
    console.warn(
      `[rank] ${unpinnedDeleted.length} deleted item(s) exceeded the per-domain pin budget (cap=${cap}) and were capped out.`,
    );
  }
  if (historical.length > pinnedHistory.length) {
    console.warn(
      `[rank] ${historical.length - pinnedHistory.length} oldest item(s) lost the historical slab to deleted pins (cap=${cap}).`,
    );
  }

  // Restore newest-first presentation for the sub-agent prompt.
  kept.sort((a, b) => b.created_utc - a.created_utc);
  return { kept, droppedByCap, droppedByFloor };
}

/** Normalize a raw handle into the comparison key used for known-handle boosts. */
export function handleKey(handle: string): string {
  return normalizeHandleKey(handle);
}
