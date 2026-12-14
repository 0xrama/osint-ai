/** Derive citation links without changing the reviewed case on disk. */
import { Case, readCase } from "../schemas/case.ts";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { coverage } from "../src/archive.ts";

export async function render(file: string) {
  const c = await readCase(file);
  const index = join(dirname(file),"archive.sqlite");
  if (await Bun.file(index).exists()) {
    using db = new Database(index,{readonly:true});
    const s = coverage(db);
    c.coverage += ` Indexed ${s.sources} distinct Reddit items from ${s.files} files. ${s.duplicates} repeated observations collapsed, ${s.filtered} versions filtered from ranking. ${s.disputed} items have differing versions. This brief includes ${c.evidence.length} evidence records.`;
    const lookup = db.prepare<{origin:string; quote:string},[string]>("SELECT origin,quote FROM records WHERE id=?");
    const versions = new Map<string,string[]>();
    for (const e of c.evidence) {
      if (!/^e_[a-f0-9]{20}$/.test(e.id)) continue;
      const row = lookup.get(e.id);
      if (!row || row.quote !== e.quote) throw Error("Check original excerpt for "+e.id);
      const ids = versions.get(row.origin) ?? [];
      ids.push(e.id);
      versions.set(row.origin,ids);
    }
    for (const [origin,refs] of versions) {
      if (refs.length < 2) continue;
      for (const ref of refs) {
        if (!c.entities.some(n=>n.id==="record-"+ref)) c.entities.push({id:"record-"+ref,name:origin+" v"+(refs.indexOf(ref)+1),type:"Record"});
      }
      for (const ref of refs.slice(1)) c.relationships.push({id:"diff-"+ref,a:"record-"+refs[0],b:"record-"+ref,
        status:"conflict",why:"Archive versions differ in text or metadata. Check both before drawing conclusions.",refs:[refs[0],ref]});
    }
  }
  for (const f of c.findings) {
    if (f.edge) continue;
    const a = "finding-"+f.id;
    c.entities.push({id:a,name:f.name,type:"Finding"});
    for (const ref of new Set(f.refs)) {
      const b = "record-"+ref;
      if (!c.entities.some(n=>n.id===b)) c.entities.push({id:b,name:"Record "+(1+c.evidence.findIndex(e=>e.id===ref)),type:"Record"});
      const id = "citation-"+c.relationships.length;
      c.relationships.push({id,a,b,status:"documented",why:"The finding cites this record. "+f.why,refs:[ref]});
      f.edge ??= id;
    }
  }
  const template = await Bun.file(new URL("../skills/html-report/template.html",import.meta.url)).text();
  const output = join(dirname(file),"report.html");
  await Bun.write(output, template.replace("CASE_PAYLOAD",()=>JSON.stringify(Case.parse(c)).replaceAll("<","\\u003c")));
  return output;
}

if (import.meta.main) console.log(await render(Bun.argv[2]));
