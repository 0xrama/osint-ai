/** Bounded archive search with FTS5 snippets, filters and conflict summaries. */
import type { Database } from "bun:sqlite";

export interface SearchFilter {
  after?: string;
  before?: string;
  sub?: string;
}

export interface ParsedQuery {
  text: string;
  filters: SearchFilter;
}

export interface SearchOptions {
  query?: string;
  page?: number;
  fts?: boolean;
  limit?: number;
}

const FILTER_RE = /(?:^|\s)(after|before|sub):(\S+)/gi;
const PAGE_SIZE = 20;
const CONFLICT_SUMMARY_LIMIT = 100;

function validDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw Error(`Invalid date filter "${value}"; expected YYYY-MM-DD`);
  }
  const date = new Date(value + "T00:00:00.000Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw Error(`Invalid date filter "${value}"; expected a real calendar date`);
  }
  return value;
}

/** Pull `after:`, `before:` and `sub:` filters out of a query string. */
export function parseQuery(raw: string): ParsedQuery {
  const filters: SearchFilter = {};
  const text = raw
    .replace(FILTER_RE, (_match, key: string, value: string) => {
      const name = key.toLowerCase();
      if (name === "after" || name === "before") filters[name] = validDate(value);
      else filters.sub = value;
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
  return { text, filters };
}

function filterClauses(filters: SearchFilter, params: string[]): string[] {
  const clauses: string[] = [];
  if (filters.after || filters.before) clauses.push("r.time != 'Unknown'");
  if (filters.after) {
    clauses.push("r.time >= ?");
    params.push(filters.after);
  }
  if (filters.before) {
    clauses.push("r.time < ?");
    params.push(filters.before);
  }
  if (filters.sub) {
    clauses.push("LOWER(r.name) = LOWER(?)");
    params.push(filters.sub);
  }
  return clauses;
}

const FIELDS = "r.id,r.origin,r.time,r.name";
const PLAIN_EXCERPT = "substr(r.quote,1,240) excerpt";
const MATCH_EXCERPT =
  "COALESCE(NULLIF(snippet(search, 1, '⟦', '⟧', '…', 24), ''), substr(r.quote,1,240)) excerpt";

function offsetFor(page: number, limit: number): number {
  return (Math.max(1, Math.floor(page)) - 1) * limit;
}

/** Search the index. Plain queries are exact phrases; `fts` enables raw FTS5 syntax. */
export function searchRecords(db: Database, options: SearchOptions = {}): unknown[] {
  const limit = options.limit ?? PAGE_SIZE;
  const offset = offsetFor(options.page ?? 1, limit);
  const raw = options.query ?? "";
  const parsed = parseQuery(raw);

  if (options.fts && !parsed.text) throw Error("--fts requires a query expression");

  if (parsed.text) {
    const expression = options.fts ? parsed.text : `"${parsed.text.replaceAll('"', '""')}"`;
    const filterParams: string[] = [];
    const clauses = filterClauses(parsed.filters, filterParams);
    const where = clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
    const sql = `SELECT ${FIELDS},${MATCH_EXCERPT} FROM search JOIN records r ON r.rowid=search.rowid
      WHERE search MATCH ?${where} ORDER BY rank, r.time DESC, r.id LIMIT ? OFFSET ?`;
    try {
      return db.query(sql).all(expression, ...filterParams, limit, offset);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw Error(`Invalid FTS query "${parsed.text}": ${message}`);
    }
  }

  const filterParams: string[] = [];
  const clauses = filterClauses(parsed.filters, filterParams);
  if (!raw.trim()) {
    clauses.unshift("(r.score IS NOT NULL OR NOT EXISTS (SELECT 1 FROM records WHERE score IS NOT NULL))");
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return db
    .query(
      `SELECT ${FIELDS},${PLAIN_EXCERPT} FROM records r ${where}
       ORDER BY r.score DESC, r.time DESC, r.id LIMIT ? OFFSET ?`,
    )
    .all(...filterParams, limit, offset);
}

/** List disputed origins' records, grouped by origin, newest page first. */
export function conflictRecords(db: Database, page = 1, limit = PAGE_SIZE): unknown[] {
  return db
    .query(
      `SELECT ${FIELDS},${PLAIN_EXCERPT} FROM records r
       WHERE origin IN (SELECT origin FROM records GROUP BY origin HAVING count(*)>1)
       ORDER BY origin, r.id LIMIT ? OFFSET ?`,
    )
    .all(limit, offsetFor(page, limit));
}

/** List every indexed record, including filtered ones. */
export function allRecords(db: Database, page = 1, limit = PAGE_SIZE): unknown[] {
  return db
    .query(
      `SELECT ${FIELDS},${PLAIN_EXCERPT} FROM records r
       ORDER BY r.score DESC, r.time DESC, r.id LIMIT ? OFFSET ?`,
    )
    .all(limit, offsetFor(page, limit));
}

/** Count disputed origins and return bounded per-origin version summaries. */
export function conflictsSummary(db: Database, limit = CONFLICT_SUMMARY_LIMIT) {
  const totals = db
    .query<{ origins: number; versions: number }, []>(
      `SELECT count(*) origins, coalesce(sum(c), 0) versions
       FROM (SELECT count(*) c FROM records GROUP BY origin HAVING count(*)>1)`,
    )
    .get()!;
  const origins = db
    .query<{ origin: string; versions: number }, [number]>(
      `SELECT origin, count(*) versions FROM records GROUP BY origin HAVING count(*)>1
       ORDER BY versions DESC, origin LIMIT ?`,
    )
    .all(limit);
  const ids = db.prepare<{ id: string }, [string]>(
    "SELECT id FROM records WHERE origin=? ORDER BY id LIMIT 20",
  );
  return {
    disputedOrigins: totals.origins,
    versions: totals.versions,
    truncated: origins.length < totals.origins,
    origins: origins.map((row) => ({ ...row, ids: ids.all(row.origin).map((r) => r.id) })),
  };
}
