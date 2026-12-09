/**
 * Regression: the sub-agent chunking budget must not fight the per-domain cap.
 *
 * This is an LLM-COST test, not a correctness test. `rank.ts` caps each domain
 * bucket at MAX_ITEMS_PER_DOMAIN deliberately so a full bucket is one prompt; if
 * MAX_PROMPT_CHARS is small enough that a full bucket overflows, every bucket
 * splits and each split costs an extra sub-agent cold start plus a
 * consolidation call. The old pair (180 items / 90 000 chars) implied 500
 * chars per item while the estimator floors at 180 + body + title, so any
 * bucket with a median body over ~320 chars silently doubled the number of
 * provider invocations per audit.
 */

import { describe, expect, test } from "bun:test";
import { MAX_ITEMS_PER_AGENT_CHUNK, MAX_PROMPT_CHARS, estimateItemChars } from "./deep-analysis.ts";
import { DEFAULT_MAX_ITEMS_PER_DOMAIN } from "./rank.ts";
import type { FilteredItem } from "../types.ts";

function item(bodyChars: number, titleChars = 60): FilteredItem {
  return {
    id: `t1_${bodyChars}`,
    type: "comment",
    subreddit: "programming",
    author: "fixtureveil",
    created_utc: 1_700_000_000,
    body: "x".repeat(bodyChars),
    title: "y".repeat(titleChars),
    is_deleted: false,
    is_removed: false,
    score: 1,
  };
}

describe("sub-agent chunk budget", () => {
  test("the per-domain cap and the chunk size are the same number", () => {
    // Two different caps means the smaller one silently wins and the other is
    // a lie in its own docstring.
    expect(MAX_ITEMS_PER_AGENT_CHUNK).toBe(DEFAULT_MAX_ITEMS_PER_DOMAIN);
  });

  test("a full bucket of typical items fits in ONE prompt", () => {
    // "Typical" here is a 400-char comment body — mid-range for a real account
    // and the case that used to overflow.
    const perItem = estimateItemChars(item(400));
    expect(perItem * MAX_ITEMS_PER_AGENT_CHUNK).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });

  test("a full bucket of long-form items still fits in ONE prompt", () => {
    // 600-char bodies: the upper half of ordinary long-form commenters.
    const perItem = estimateItemChars(item(600, 100));
    expect(perItem * MAX_ITEMS_PER_AGENT_CHUNK).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });

  test("a bucket of essay-length items still splits (the safety net)", () => {
    // Every item at the 1200-char clamp: 180 x 1600 = 288k chars. Splitting
    // here is correct — the budget must not be raised to swallow it.
    const perItem = estimateItemChars(item(1_200, 220));
    expect(perItem * MAX_ITEMS_PER_AGENT_CHUNK).toBeGreaterThan(MAX_PROMPT_CHARS);
  });

  test("the estimator is monotonic in body length and capped per item", () => {
    expect(estimateItemChars(item(50))).toBeLessThan(estimateItemChars(item(500)));
    // Body is clamped at MAX_CHARS_PER_ITEM (1200) — an enormous post must not
    // be counted as if all of it were sent.
    expect(estimateItemChars(item(50_000))).toBe(estimateItemChars(item(1_200)));
  });
});
