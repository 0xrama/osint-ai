import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "./archive.ts";
import { scanIdentifiers } from "./scan.ts";

test("scan inventories emails and handles with counts and evidence IDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scan-"));
  try {
    const file = join(dir, "records.jsonl");
    const rows = [
      {
        id: "a",
        title: "Contact",
        selftext: "Reach Jane [at] Example [dot] ORG, github.com/octocat, Twitter: @octocat",
        subreddit: "alpha",
        created_utc: 1600000000,
      },
      {
        id: "b",
        title: "More",
        selftext: "again jane@example.org and github.com/octocat",
        subreddit: "alpha",
        created_utc: 1600000100,
      },
      {
        id: "c",
        title: "Profile",
        selftext: "https://old.reddit.com/user/target_user",
        subreddit: "alpha",
        created_utc: 1600000200,
      },
    ];
    await Bun.write(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    using db = new Database(join(dir, "archive.sqlite"));
    await indexFiles(db, [file]);

    const result = scanIdentifiers(db, { auditedUsername: "target_user" });
    expect(result.recordsScanned).toBe(3);
    expect(result.truncated).toBe(false);

    const email = result.emails.find((entry) => entry.value === "jane@example.org");
    expect(email).toMatchObject({ count: 2 });
    expect(email?.ids).toHaveLength(2);

    const github = result.socialHandles.find((entry) => entry.platform === "github");
    expect(github).toMatchObject({ handle: "octocat", url: "https://github.com/octocat", count: 2 });
    expect(github?.ids).toHaveLength(2);

    const x = result.socialHandles.find((entry) => entry.platform === "x");
    expect(x).toMatchObject({ handle: "octocat", count: 1 });

    expect(result.socialHandles.some((entry) => entry.platform === "reddit")).toBe(false);

    const limited = scanIdentifiers(db, { maxGroups: 1 });
    expect(limited.truncated).toBe(true);
    expect(limited.emails.length + limited.socialHandles.length).toBeLessThanOrEqual(2);
  } finally {
    await rm(dir, { recursive: true });
  }
});
