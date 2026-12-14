/** Stable IDs keep citations intact when agents reorder the case file. */
import { z } from "zod";

const text = z.string().trim().min(1);
const id = text.regex(/^[\w.-]+$/);
const refs = z.array(id).min(1);
export const Case = z.strictObject({
  code: id, title: text, label: text, date: z.iso.date(),
  summary: text, citations: z.array(id), coverage: text, methodology: text,
  evidence: z.array(z.strictObject({
    id, name: text, time: text, quote: text, source: text,
  })).min(1),
  entities: z.array(z.strictObject({
    id, name: text, type: text, x: z.number().optional(), y: z.number().optional(),
  })),
  relationships: z.array(z.strictObject({
    id, a: id, b: id, why: text, refs,
    status: z.enum(["documented", "open", "conflict"]),
  })),
  findings: z.array(z.strictObject({
    id, name: text, why: text, limit: text, refs, edge: id.optional(),
    priority: z.enum(["High", "Medium", "Low"]),
  })),
}).superRefine((c, ctx) => {
  function check(ok: boolean, message: string) {
    if (!ok) ctx.addIssue({ code: "custom", message });
  }
  for (const rows of [c.evidence, c.entities, c.relationships, c.findings]) {
    check(new Set(rows.map(r => r.id)).size === rows.length, "Duplicate ID in collection");
  }
  const evidence = new Set(c.evidence.map(r => r.id));
  const entities = new Set(c.entities.map(r => r.id));
  const edges = new Set(c.relationships.map(r => r.id));
  for (const row of [...c.relationships, ...c.findings, { id: "summary", refs: c.citations }]) {
    for (const ref of row.refs) check(evidence.has(ref), row.id + " cites missing evidence " + ref);
  }
  for (const r of c.relationships) {
    check(entities.has(r.a) && entities.has(r.b) && r.a !== r.b, "Invalid endpoints for " + r.id);
  }
  for (const f of c.findings) {
    if (f.edge) check(edges.has(f.edge), "Missing relationship for " + f.id);
  }
});

export async function readCase(file: string) {
  if (!file) throw Error("Pass a case JSON path");
  const result = Case.safeParse(await Bun.file(file).json());
  if (!result.success) throw Error(z.prettifyError(result.error));
  return result.data;
}
