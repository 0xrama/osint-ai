/** Bound agent output and page through local records without loading case data. */
import { Database } from "bun:sqlite";

const [run, query = "", page = "1"] = Bun.argv.slice(2);
if (!run || !/^[\w-]+$/.test(run) || !/^[1-9]\d*$/.test(page)) throw Error("Usage: bun run search RUN [phrase|:conflicts|:all] [page]");
using db = new Database("runs/"+run+"/archive.sqlite", {readonly:true});
const offset = (Number(page)-1)*20;
const fields = "r.id,r.origin,r.time,r.name,substr(r.quote,1,240) excerpt";
if (query && ![":conflicts",":all"].includes(query)) {
  console.log(JSON.stringify(db.query(`SELECT ${fields} FROM search JOIN records r ON r.rowid=search.rowid
    WHERE search MATCH ? ORDER BY rank,r.id LIMIT 20 OFFSET ?`).all('"'+query.replaceAll('"','""')+'"',offset)));
} else {
  const where = query === ":conflicts" ? "WHERE origin IN (SELECT origin FROM records GROUP BY origin HAVING count(*)>1)" : query ? "" : "WHERE score IS NOT NULL";
  console.log(JSON.stringify(db.query(`SELECT ${fields} FROM records r ${where}
    ORDER BY ${query === ":conflicts" ? "origin" : "score DESC,time DESC"},id LIMIT 20 OFFSET ?`).all(offset)));
}
