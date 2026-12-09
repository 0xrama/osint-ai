/**
 * Bounded-concurrency helper + shared identity heuristics.
 *
 * The pool is the mechanism behind the sweep/GitHub/CDX speedup, so its two
 * contracts are worth pinning: it never exceeds `limit` in flight, and results
 * come back in INPUT order regardless of completion order (every caller relies
 * on that to keep reports deterministic).
 *
 * The heuristics tests cover the exact inputs where the old per-module copies
 * disagreed — that divergence was a live bug, not just duplication.
 */

import { describe, expect, test } from "bun:test";
import { mapPool, ioConcurrency, DEFAULT_IO_CONCURRENCY } from "./concurrency.ts";
import { isContentlessEmail, isSeededHandleWord, looksLikeRealName } from "./text-heuristics.ts";

describe("mapPool", () => {
  test("never runs more than `limit` tasks at once", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapPool([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return n;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1); // it actually parallelised
  });

  test("returns results in input order even when later items finish first", async () => {
    const items = [40, 30, 20, 10, 0];
    const out = await mapPool(items, 5, async (delay) => {
      await new Promise((r) => setTimeout(r, delay));
      return `done-${delay}`;
    });
    expect(out).toEqual(items.map((d) => `done-${d}`));
  });

  test("passes the index, handles empty input, and clamps a limit above the item count", async () => {
    expect(await mapPool([], 4, async () => 1)).toEqual([]);
    const out = await mapPool(["a", "b"], 99, async (item, i) => `${i}:${item}`);
    expect(out).toEqual(["0:a", "1:b"]);
  });

  test("a limit below 1 still makes progress (serial fallback)", async () => {
    const out = await mapPool([1, 2, 3], 0, async (n) => n * 2);
    expect(out).toEqual([2, 4, 6]);
  });
});

describe("ioConcurrency", () => {
  test("defaults, and clamps env overrides into 1..16", () => {
    const saved = process.env.OSINT_IO_CONCURRENCY;
    try {
      delete process.env.OSINT_IO_CONCURRENCY;
      expect(ioConcurrency()).toBe(DEFAULT_IO_CONCURRENCY);
      process.env.OSINT_IO_CONCURRENCY = "2";
      expect(ioConcurrency()).toBe(2);
      process.env.OSINT_IO_CONCURRENCY = "500";
      expect(ioConcurrency()).toBe(16);
      process.env.OSINT_IO_CONCURRENCY = "nonsense";
      expect(ioConcurrency()).toBe(DEFAULT_IO_CONCURRENCY);
    } finally {
      if (saved === undefined) delete process.env.OSINT_IO_CONCURRENCY;
      else process.env.OSINT_IO_CONCURRENCY = saved;
    }
  });
});

describe("identity heuristics (single definition)", () => {
  test("platform plumbing is never a seed or a bridge target", () => {
    for (const word of ["github", "download", "trending_repos", "GitHub", "x", "in"]) {
      expect(isSeededHandleWord(word)).toBe(true);
    }
    expect(isSeededHandleWord("fixtureveil")).toBe(false);
  });

  test("only machine-generated mailboxes are contentless", () => {
    expect(isContentlessEmail("1234+fixture@users.noreply.github.com")).toBe(true);
    expect(isContentlessEmail("bot@bots.noreply.github.com")).toBe(true);
    expect(isContentlessEmail("dependabot[bot]@users.noreply.github.com")).toBe(true);
    // A short local part is NOT provably machine-generated — the old
    // identity-graph copy dropped these from the graph while corroboration
    // counted them, which is the divergence this definition removes.
    expect(isContentlessEmail("jo@example.com")).toBe(false);
    expect(isContentlessEmail("fixture@personal.io")).toBe(false);
    expect(isContentlessEmail("noreply@somecompany.com")).toBe(false);
  });

  test("a real name is two capitalized tokens that are not the handle re-spelled", () => {
    expect(looksLikeRealName("Rohan Sharma", "0xfixture")).toBe(true);
    expect(looksLikeRealName("rohan sharma", "0xfixture")).toBe(false); // no capital
    expect(looksLikeRealName("rohan", "0xfixture")).toBe(false); // one token
    expect(looksLikeRealName("0x crypto whale", "0xfixture")).toBe(false); // no capital token
    // The guard the identity-graph copy had lost: a name that is just the
    // handle, repeated per token, is a handle echo.
    expect(looksLikeRealName("fixtureveil", "fixtureveil")).toBe(false);
    expect(looksLikeRealName("Fixtureveil Fixtureveil", "fixtureveil")).toBe(false);
  });
});
