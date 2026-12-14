/** Keep original archive parts alongside the editable review file. */
import { importCase } from "./import.ts";
import { downloadUser } from "../src/reddit/download.ts";
import { RunControl, defaultScanLimits, runWithControl } from "../src/runtime/run-control.ts";

const username = Bun.argv[2]?.replace(/^u\//, "");
if (!username || !/^[\w-]+$/.test(username)) throw Error("Usage: bun run download USERNAME [YYYY-MM-DD]");
const after = Bun.argv[3];
if (after && (!/^\d{4}-\d{2}-\d{2}$/.test(after) || !Number.isFinite(Date.parse(after)))) throw Error("Expected YYYY-MM-DD");
const dir = "runs/" + username + "/raw";
const control = new RunControl(defaultScanLimits());
try {
  await runWithControl(control, () => downloadUser(username, { dir, after }, console.error));
} finally {
  control.dispose();
}
const files = [];
for await (const file of new Bun.Glob("*.jsonl").scan(dir)) {
  const path = dir + "/" + file;
  if (Bun.file(path).size) files.push(path);
}
if (!files.length) throw Error("No archive records downloaded");
console.log(files.sort().join("\n"));
await importCase(username, files);
