/** Inventory direct identifiers from an indexed archive as leads, not evidence. */
import { Database } from "bun:sqlite";
import { scanIdentifiers } from "../src/scan.ts";

const [run, audited] = Bun.argv.slice(2);
if (!run || !/^[\w-]+$/.test(run)) throw Error("Usage: bun run scan RUN [AUDITED_USERNAME]");
using db = new Database("runs/" + run + "/archive.sqlite", { readonly: true });
console.log(JSON.stringify(scanIdentifiers(db, { auditedUsername: audited })));
