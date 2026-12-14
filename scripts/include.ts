/** Bring selected evidence and all its source locations into a review. */
import { Database } from "bun:sqlite";
import { rename } from "node:fs/promises";
import { Case, readCase } from "../schemas/case.ts";
import { selectRecords } from "../src/archive.ts";

const [run,...ids] = Bun.argv.slice(2);
if (!run || !/^[\w-]+$/.test(run) || !ids.length) throw Error("Usage: bun run include RUN ID ...");
const dir = "runs/"+run;
const file = dir+"/case.json";
const c = await readCase(file);
using db = new Database(dir+"/archive.sqlite",{readonly:true});
const rows = selectRecords(db,ids);
if (rows.length !== new Set(ids).size) throw Error("Unknown evidence ID");
const keep = c.evidence.filter(e=>!ids.includes(e.id));
const updated = Case.parse({...c,evidence:[...keep,...rows]});
await Bun.write(file+".tmp", JSON.stringify(updated,null,2)+"\n");
await rename(file+".tmp",file);
