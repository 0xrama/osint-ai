/** Refresh archive checkpoints without overwriting an agent's review. */
import { Database } from "bun:sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { Case, readCase } from "../schemas/case.ts";
import { coverage, indexFiles, selectRecords } from "../src/archive.ts";

export async function importCase(run: string, files: string[]) {
  if (!/^[\w-]+$/.test(run ?? "") || !files.length) throw Error("Usage: bun run import RUN case.json | archive.jsonl ...");
  const dir = "runs/" + run;
  await mkdir(dir, {recursive:true});
  const file = dir + "/case.json";
  if (files.length === 1 && files[0].endsWith(".json")) {
    await writeFile(file, JSON.stringify(await readCase(files[0]), null, 2)+"\n", {flag:"wx"});
    return;
  }
  using db = new Database(dir + "/archive.sqlite");
  const processed = await indexFiles(db,files);
  const stats = coverage(db);
  await Bun.write(dir+"/coverage.json", JSON.stringify(stats,null,2)+"\n");
  console.log({processed,...stats});
  if (await Bun.file(file).exists()) return;
  const c = Case.parse({
    code: run, title: "Archive review", date: new Date().toISOString().slice(0, 10),
    label: "Draft", summary: "Records indexed. Review pending.", citations: [],
    coverage: "Selected excerpts only. Archive completeness unknown.",
    methodology: "Ranked by content and recency. Independent verification pending.",
    evidence: selectRecords(db), entities: [], relationships: [], findings: [],
  });
  await writeFile(file, JSON.stringify(c,null,2)+"\n", {flag:"wx"});
}

if (import.meta.main) await importCase(Bun.argv[2], Bun.argv.slice(3));
