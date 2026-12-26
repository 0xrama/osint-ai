import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "./archive.ts";
import { allRecords, conflictRecords, conflictsSummary, parseQuery, searchRecords } from "./search.ts";

interface Row {
  id: string;
  origin: string;
  time: string;
  name: string;
  excerpt: string;
}

async function withIndex(rows: unknown[], fn: (db: Database) => Promise<void> | void) {
  const dir = await mkdtemp(join(tmpdir(), "search-"));
  try {
    const file = join(dir, "records.jsonl");
    await Bun.write(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    using db = new Database(join(dir, "archive.sqlite"));
    await indexFiles(db, [file]);
    await fn(db);
  } finally {
    await rm(dir, { recursive: true });
  }
}

const records = [
  {
    id: "long",
    title: "Long post",
    selftext: "x".repeat(300) + " needlephrase appears here",
    subreddit: "alpha",
    author: "u1",
    created_utc: 1600000000,
    permalink: "/r/alpha/long",
  },
  {
    id: "other",
    title: "Other post",
    selftext: "needlephrase again",
    subreddit: "beta",
    author: "u1",
    created_utc: 1600000100,
    permalink: "/r/beta/other",
  },
  {
    id: "unknown",
    title: "Unknown time",
    selftext: "needlephrase unknown",
    subreddit: "alpha",
    author: "u1",
    permalink: "/r/alpha/unknown",
  },
  {
    id: "dup",
    title: "Dup",
    selftext: "version one",
    subreddit: "alpha",
    author: "u1",
    created_utc: 1600000200,
    permalink: "/r/alpha/dup",
  },
  {
    id: "dup",
    title: "Dup",
    selftext: "version two",
    subreddit: "alpha",
    author: "u1",
    created_utc: 1600000200,
    permalink: "/r/alpha/dup",
  },
];

test("search snippets center on matches beyond the old 240-character preview", async () => {
  await withIndex(records, (db) => {
    const rows = searchRecords(db, { query: "needlephrase" }) as Row[];
    const long = rows.find((row) => row.origin === "t3_long");
    expect(long).toBeDefined();
    expect(long!.excerpt).toContain("needlephrase");
    expect(long!.excerpt).toContain("⟦needlephrase⟧");
  });
});

test("plain queries stay exact phrases while --fts enables prefix and boolean syntax", async () => {
  await withIndex(records, (db) => {
    expect(searchRecords(db, { query: "needle*" })).toEqual([]);
    const prefix = searchRecords(db, { query: "needle*", fts: true }) as Row[];
    expect(prefix.some((row) => row.origin === "t3_long")).toBe(true);
    const either = searchRecords(db, { query: "needlephrase OR version", fts: true }) as Row[];
    expect(either.length).toBeGreaterThanOrEqual(4);
  });
});

test("malformed FTS expressions report the query", async () => {
  await withIndex(records, (db) => {
    expect(() => searchRecords(db, { query: '"unterminated', fts: true })).toThrow(/Invalid FTS query/);
  });
});

test("after/before/sub filters parse, validate and combine with phrase search", async () => {
  expect(parseQuery("needlephrase after:2020-09-13 sub:beta")).toEqual({
    text: "needlephrase",
    filters: { after: "2020-09-13", sub: "beta" },
  });
  expect(() => parseQuery("after:2020-02-30")).toThrow(/Invalid date filter/);

  await withIndex(records, (db) => {
    const dated = searchRecords(db, { query: "needlephrase after:2020-09-13 before:2020-09-14" }) as Row[];
    expect(dated.map((row) => row.origin).sort()).toEqual(["t3_long", "t3_other"]);

    const before = searchRecords(db, { query: "needlephrase before:2020-09-13" }) as Row[];
    expect(before).toEqual([]);

    const beta = searchRecords(db, { query: "needlephrase sub:beta" }) as Row[];
    expect(beta.map((row) => row.origin)).toEqual(["t3_other"]);
  });
});

test("empty ranked search falls back when every record is filtered", async () => {
  await withIndex(
    [{ id: "c1", body: "lol", subreddit: "alpha", author: "u1", created_utc: 1600000000 }],
    (db) => {
      const rows = searchRecords(db) as Row[];
      expect(rows.length).toBe(1);
      expect(rows[0].excerpt).toBe("lol");
    },
  );
});

test("conflict listings and summaries count disputed origins", async () => {
  await withIndex(records, (db) => {
    const summary = conflictsSummary(db);
    expect(summary.disputedOrigins).toBe(1);
    expect(summary.versions).toBe(2);
    expect(summary.origins[0].origin).toBe("t3_dup");
    expect(summary.origins[0].ids).toHaveLength(2);
    expect(summary.truncated).toBe(false);

    const listed = conflictRecords(db) as Row[];
    expect(listed.map((row) => row.origin)).toEqual(["t3_dup", "t3_dup"]);
    expect(allRecords(db).length).toBeGreaterThanOrEqual(5);
  });
});
