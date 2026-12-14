/** Incremental, local evidence index. Keep alternative versions and every file location. */
import { Database } from "bun:sqlite";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { relative, resolve } from "node:path";
import { heuristicFilter } from "./analysis/filter.ts";
import { scoreItem } from "./analysis/rank.ts";

const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const context = { keywordWeights: [], subreddits: [], knownHandleKeys: [] };

export async function indexFiles(db: Database, files: string[]) {
  db.exec(`CREATE TABLE IF NOT EXISTS inputs(path TEXT PRIMARY KEY, bytes INTEGER, lines INTEGER, digest TEXT);
    CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, origin TEXT, name TEXT, time TEXT, quote TEXT, score INTEGER);
    CREATE INDEX IF NOT EXISTS ranked ON records(score DESC,time DESC,id);
    CREATE INDEX IF NOT EXISTS origins ON records(origin);
    CREATE TABLE IF NOT EXISTS locations(id TEXT, source TEXT, PRIMARY KEY(id, source));
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(name,quote);`);
  const insert = db.prepare("INSERT OR IGNORE INTO records VALUES(?,?,?,?,?,?)");
  const addText = db.prepare("INSERT INTO search(rowid,name,quote) VALUES(?,?,?)");
  const locate = db.prepare("INSERT OR IGNORE INTO locations VALUES(?,?)");
  let processed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const path of new Set(files.map(f => resolve(f)))) {
      const prev = db.query<{ bytes:number; lines:number; digest:string },[string]>("SELECT * FROM inputs WHERE path=?").get(path);
      const size = Bun.file(path).size;
      const digest = new Bun.CryptoHasher("sha256");
      const start = prev?.bytes ?? 0;
      if (prev) {
        if (start) for await (const chunk of createReadStream(path, {end:start-1})) digest.update(chunk);
        if (size < start || digest.copy().digest("hex") !== prev.digest) throw Error(path + " changed before checkpoint. Import into a new run.");
        if (size === start) continue;
      }
      let line = prev?.lines ?? 0;
      if (size > start) {
        const stream = createReadStream(path, {start, end:size-1});
        const lines = createInterface({input:stream});
        stream.on("data", chunk => digest.update(chunk));
        for await (const raw of lines) {
          line++;
          if (!raw.trim()) continue;
          processed++;
          const row = JSON.parse(raw);
          const post = row.title != null || row.selftext != null;
          const quote = [row.title, row.selftext, row.body].filter(Boolean).join("\n").trim();
          const source = relative(process.cwd(),path) + ":" + line;
          if (!quote) throw Error(source + " has no text");
          const name = row.subreddit?.trim() || "Reddit";
          const time = row.created_utc ? new Date(Number(row.created_utc)*1000).toISOString() : "Unknown";
          const origin = row.id ? (post ? "t3_" : "t1_") + row.id : row.permalink || hash(JSON.stringify([name,time,quote,row.author]));
          const id = "e_" + hash(JSON.stringify([origin,name,time,quote])).slice(0,20);
          const body = row.body ?? row.selftext ?? "";
          const item = { ...row, id, subreddit:name, body, selftext:body, created_utc:Number(row.created_utc)||0,
            is_deleted:row.is_deleted || row.author === "[deleted]", is_removed:!!row.is_removed };
          const [kept] = post ? heuristicFilter([item],[]) : heuristicFilter([],[item]);
          const result = insert.run(id,origin,name,time,quote,kept ? scoreItem(kept,context) : null);
          if (result.changes) addText.run(result.lastInsertRowid,name,quote);
          locate.run(id,source + " " + (row.permalink || origin));
        }
      }
      db.run("INSERT OR REPLACE INTO inputs VALUES(?,?,?,?)",[path,size,line,digest.digest("hex")]);
    }
    db.exec("COMMIT");
    return processed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function coverage(db: Database) {
  return db.query<Record<string, number | string | null>, []>(`SELECT (SELECT count(*) FROM inputs) files, count(*) versions,
    count(distinct origin) sources, count(*)-count(score) filtered,
    (SELECT count(*) FROM locations)-count(*) duplicates,
    (SELECT count(*) FROM (SELECT origin FROM records GROUP BY origin HAVING count(*)>1)) disputed,
    min(nullif(time,'Unknown')) earliest, max(nullif(time,'Unknown')) latest FROM records`).get()!;
}

export function selectRecords(db: Database, ids: string[] = []) {
  return db.query(`SELECT id,name,time,quote,(SELECT group_concat(source, ' | ') FROM locations l WHERE l.id=r.id) source
    FROM records r ${ids.length ? "WHERE id IN ("+ids.map(()=>"?").join(",")+")" : "WHERE score IS NOT NULL OR NOT EXISTS (SELECT 1 FROM records WHERE score IS NOT NULL) ORDER BY score DESC,time DESC,id LIMIT 24"}`).all(...ids);
}
