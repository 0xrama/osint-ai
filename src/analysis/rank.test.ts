/**
 * Ranking / cutoff behaviour, pinned.
 *
 * The cutoff is deterministic, so it is testable without an LLM: given a
 * bucket, which items survive the signal floor, the per-domain cap, and the
 * historical slab. The regression this guards is the one the review caught —
 * recency is worth as much as the floor, so a pure recency sort silently
 * reduces a 7-year history to "what they said last quarter" and the deep
 * crumbs (hometown, school, first employer) never reach a sub-agent.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_ITEMS_PER_DOMAIN,
  HISTORICAL_PIN_BUDGET,
  MIN_SIGNAL_SCORE,
  rankAndCapBucket,
  type RankContext,
} from "./rank.ts";
import type { FilteredItem } from "../types.ts";

const NOW = Math.floor(Date.now() / 1000);
const YEAR = 365 * 86_400;

/** A bucket context with no keyword affinity, so scores come from recency,
 *  subreddit affinity and identifiers only — i.e. the worst case for old items. */
const ctx: RankContext = { keywordWeights: [], subreddits: [], knownHandleKeys: [] };

function item(partial: Partial<FilteredItem> & { id: string; created_utc: number }): FilteredItem {
  return {
    type: "comment",
    subreddit: "unrelated",
    body: "hmm",
    is_deleted: false,
    is_removed: false,
    score: 1,
    ...partial,
  };
}

afterEach(() => {
  delete process.env.DEEP_EXHAUSTIVE;
});

describe("rankAndCapBucket — historical slab", () => {
  test("an old zero-signal item survives the floor and the cutoff", () => {
    const recent = item({ id: "recent", created_utc: NOW - 86_400 });
    const ancient = item({ id: "ancient", created_utc: NOW - 7 * YEAR, body: "i grew up in coimbatore" });

    const { kept, droppedByFloor, droppedByCap } = rankAndCapBucket([recent, ancient], ctx, DEFAULT_MAX_ITEMS_PER_DOMAIN);

    // The ancient item scores 0 (no recency, no keyword, no identifier) — it is
    // kept ONLY because it is the bucket's oldest item.
    expect(kept.map((i) => i.id)).toContain("ancient");
    expect(droppedByFloor).toBe(0); // rescued, not counted as low-signal
    expect(droppedByCap).toBe(0);
  });

  test("recency alone still clears the floor for fresh items", () => {
    const recentNoise = item({ id: "noise", created_utc: NOW - 10 * 86_400, body: "lol" });
    const { kept } = rankAndCapBucket([recentNoise], ctx, DEFAULT_MAX_ITEMS_PER_DOMAIN);
    // 10 days old = full recency bonus (15) > MIN_SIGNAL_SCORE, so it survives;
    // this pins that the slab did not accidentally turn the floor off.
    expect(kept.map((i) => i.id)).toContain("noise");
    expect(MIN_SIGNAL_SCORE).toBeLessThan(15);
  });

  test("the slab is bounded — only the oldest HISTORICAL_PIN_BUDGET items are rescued", () => {
    // 40 ancient items, all invisible to the scorer, cap large enough that the
    // cap is not what trims them.
    const ancients = Array.from({ length: 40 }, (_, i) =>
      item({ id: `old${String(i).padStart(2, "0")}`, created_utc: NOW - (6 * YEAR + i * 86_400) }),
    );
    const { kept } = rankAndCapBucket(ancients, ctx, DEFAULT_MAX_ITEMS_PER_DOMAIN);
    expect(kept.length).toBe(HISTORICAL_PIN_BUDGET);
  });

  test("the slab never grows the bucket past the cap", () => {
    const cap = 20;
    const ancients = Array.from({ length: 15 }, (_, i) =>
      item({ id: `old${i}`, created_utc: NOW - (6 * YEAR + i * 86_400) }),
    );
    const deleted = Array.from({ length: cap }, (_, i) =>
      item({ id: `del${i}`, created_utc: NOW - i * 86_400, is_deleted: true }),
    );
    const { kept } = rankAndCapBucket([...deleted, ...ancients], ctx, cap);
    expect(kept.length).toBeLessThanOrEqual(cap);
  });

  test("kept + droppedByCap + droppedByFloor always equals the bucket size", () => {
    const items = [
      item({ id: "recent", created_utc: NOW - 86_400 }),
      item({ id: "old-low", created_utc: NOW - 6 * YEAR }),
      item({ id: "old-mid", created_utc: NOW - 5 * YEAR, body: "email me at a@b.com" }),
      item({ id: "deleted", created_utc: NOW - 2 * YEAR, is_deleted: true }),
    ];
    const { kept, droppedByCap, droppedByFloor } = rankAndCapBucket(items, ctx, 3);
    expect(kept.length + droppedByCap + droppedByFloor).toBe(items.length);
  });

  test("exhaustive mode keeps everything (no slab, no cap)", () => {
    process.env.DEEP_EXHAUSTIVE = "1";
    const items = Array.from({ length: 25 }, (_, i) => item({ id: `i${i}`, created_utc: NOW - i * YEAR }));
    const { kept, droppedByCap, droppedByFloor } = rankAndCapBucket(items, ctx, 5);
    expect(kept.length).toBe(items.length);
    expect(droppedByCap).toBe(0);
    expect(droppedByFloor).toBe(0);
  });
});
