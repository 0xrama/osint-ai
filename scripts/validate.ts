/** Check structure and references without rendering a report. */
import { readCase } from "../schemas/case.ts";
const c = await readCase(Bun.argv[2]);
console.log(c.code, c.evidence.length, "records,", c.findings.length, "findings validated");
