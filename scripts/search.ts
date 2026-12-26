/** Bound agent output and page through local records without loading case data. */
import { Database } from "bun:sqlite";
import { allRecords, conflictRecords, conflictsSummary, searchRecords } from "../src/search.ts";

const run = Bun.argv[2];
if (!run || !/^[\w-]+$/.test(run)) {
  throw Error('Usage: bun run search RUN [query|:conflicts|:conflicts-summary|:all] [page] [--fts]');
}

let fts = false;
const positional: string[] = [];
for (const arg of Bun.argv.slice(3)) {
  if (arg === "--fts") fts = true;
  else positional.push(arg);
}
const [query = "", page = "1"] = positional;
if (positional.length > 2 || !/^[1-9]\d*$/.test(page)) {
  throw Error('Usage: bun run search RUN [query|:conflicts|:conflicts-summary|:all] [page] [--fts]');
}
if (fts && (!query || query.startsWith(":"))) throw Error("--fts requires a plain query expression");

using db = new Database("runs/" + run + "/archive.sqlite", { readonly: true });
const pageNumber = Number(page);
if (query === ":conflicts") console.log(JSON.stringify(conflictRecords(db, pageNumber)));
else if (query === ":conflicts-summary") console.log(JSON.stringify(conflictsSummary(db)));
else if (query === ":all") console.log(JSON.stringify(allRecords(db, pageNumber)));
else console.log(JSON.stringify(searchRecords(db, { query, page: pageNumber, fts })));
