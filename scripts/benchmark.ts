/** Measure actual local files without changing their run or persisting another index. */
import { Database } from "bun:sqlite";
import { indexFiles, selectRecords } from "../src/archive.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const files = Bun.argv.slice(2);
if (!files.length) throw Error("Pass one or more JSONL files");
const dir = await mkdtemp(join(tmpdir(),"osint-bench-"));
try {
  using db = new Database(join(dir,"index.sqlite"));
  for (const phase of ["initial","unchanged"]) {
    const start = performance.now();
    const rows = await indexFiles(db,files);
    const indexed = performance.now();
    const selected = selectRecords(db).length;
    console.log({phase,rows,indexMs:indexed-start,selected,selectionMs:performance.now()-indexed});
  }
} finally {
  await rm(dir,{recursive:true});
}
