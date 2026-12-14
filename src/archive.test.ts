/** Exercise append checkpoints, conflict preservation and the offline report together. */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverage, indexFiles, selectRecords } from "./archive.ts";
import { render } from "../scripts/report.ts";
import { readCase } from "../schemas/case.ts";

test("archive resumes, preserves versions, and renders citations without changing the review", async () => {
  const dir = await mkdtemp(join(tmpdir(),"archive-"));
  try {
    using db = new Database(join(dir,"archive.sqlite"));
    const file = join(dir,"posts.jsonl");
    const row = (body:string) => JSON.stringify({id:"abc",body})+"\n";
    await Bun.write(file,row("sample text")+row("sample text"));
    expect(await indexFiles(db,[file])).toBe(2);
    expect(await indexFiles(db,[file])).toBe(0);
    await appendFile(file,row("</script><b>updated</b>"));
    expect(await indexFiles(db,[file])).toBe(1);
    expect(coverage(db)).toMatchObject({sources:1,versions:2,duplicates:1,disputed:1});
    const evidence = selectRecords(db) as {id:string}[];
    const review = join(dir,"case.json");
    const c = await readCase("examples/northbank.json");
    const json = JSON.stringify({...c,evidence,citations:[],entities:[],relationships:[],
      findings:[{...c.findings[0],edge:undefined,refs:[evidence[0].id]}]});
    await Bun.write(review,json);
    const html = await Bun.file(await render(review)).text();
    expect(html).toContain("Archive versions differ");
    expect(html).toContain("The finding cites this record");
    expect(html).not.toContain("</script><b>updated");
    expect(await Bun.file(review).text()).toBe(json);
    await Bun.write(file,row("edited"));
    await expect(indexFiles(db,[file])).rejects.toThrow("checkpoint");
  } finally {
    await rm(dir,{recursive:true});
  }
});
