/**
 * Durable scan-job store (SQLite via `bun:sqlite`).
 *
 * The web panel used to keep jobs in a module-level `Map`, so a restart lost
 * every queued/running scan — including its options snapshot — with no way to
 * tell which jobs had been in flight. This store makes job state survive
 * process restarts:
 *
 *   - `jobs`     — one row per scan (status, options snapshot, limits,
 *                  timestamps, report file, error, retry lineage).
 *   - `job_logs` — append-only telemetry, so the SSE console can replay a
 *                  finished/interrupted job after a restart.
 *
 * The in-memory ScanJob objects in server.ts remain the live runtime view
 * (subscribers, controller handles); every state transition is written here
 * synchronously as well. SQLite's sync API suits this: writes are a few
 * hundred per scan, not per request.
 *
 * Options and limits are stored as JSON snapshots taken when the job was
 * created. That is deliberate: a retry must reuse the provider/model/toggle
 * set the interrupted scan actually ran with, not whatever env/defaults say
 * now. Schema changes are additive (columns are only ever added), and the
 * reader tolerates older rows by defaulting missing fields.
 */

import { Database } from "bun:sqlite";

export type JobStatus =
	| "queued"
	| "running"
	| "completed"
	| "failed"
	/** Stopped by the operator (no report saved). */
	| "cancelled"
	/** Unfinished when the server restarted; retryable. */
	| "interrupted"
	/** Finished partially: deadline or outbound/LLM budget hit (report saved). */
	| "timed_out";

/** Provider/model/toggle snapshot taken at job creation. */
export interface JobOptionsSnapshot {
	username: string;
	web: boolean;
	twitter: boolean;
	years: number;
	json: boolean;
	provider: string;
	model: string;
	subjectName: string;
}

/** Scan-wide limits snapshot taken at job creation. */
export interface JobLimitsSnapshot {
	deadlineMs?: number;
	maxOutboundRequests?: number;
	maxLlmCalls?: number;
}

export interface JobLogEntry {
	at: string;
	kind: string;
	message: string;
}

export interface JobRecord {
	id: string;
	status: JobStatus;
	options: JobOptionsSnapshot;
	limits: JobLimitsSnapshot;
	startedAt: string;
	updatedAt: string;
	completedAt: string | null;
	reportFile: string | null;
	brief: string | null;
	error: string | null;
	abortReason: string | null;
	retryOf: string | null;
	/** Populated by getJob()/listJobs({withLogs:true}); [] otherwise. */
	logs: JobLogEntry[];
}

/** Fields a caller may update after creation. Limits/options are immutable. */
export type JobPatch = Partial<
	Pick<JobRecord, "status" | "updatedAt" | "completedAt" | "reportFile" | "brief" | "error" | "abortReason" | "retryOf">
>;

export interface JobStore {
	createJob(record: Omit<JobRecord, "logs">): void;
	updateJob(id: string, patch: JobPatch): void;
	appendLog(id: string, entry: JobLogEntry): void;
	getJob(id: string): JobRecord | null;
	listJobs(opts?: { withLogs?: boolean; logLimit?: number }): JobRecord[];
	logsFor(id: string, limit?: number): JobLogEntry[];
	/** Mark queued/running jobs interrupted (call once on server boot).
	 *  Returns the number of jobs affected. */
	markUnfinishedInterrupted(reason: string): number;
	close(): void;
}

interface JobRow {
	id: string;
	status: string;
	options: string;
	limits: string;
	started_at: string;
	updated_at: string;
	completed_at: string | null;
	report_file: string | null;
	brief: string | null;
	error: string | null;
	abort_reason: string | null;
	retry_of: string | null;
}

interface LogRow {
	at: string;
	kind: string;
	message: string;
}

/** JS patch key → jobs column. Only these columns are writable. */
const PATCH_COLUMNS: Record<keyof JobPatch, string> = {
	status: "status",
	updatedAt: "updated_at",
	completedAt: "completed_at",
	reportFile: "report_file",
	brief: "brief",
	error: "error",
	abortReason: "abort_reason",
	retryOf: "retry_of",
};

function parseJson<T>(raw: string, fallback: T): T {
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToRecord(row: JobRow, logs: JobLogEntry[] = []): JobRecord {
	return {
		id: row.id,
		status: row.status as JobStatus,
		options: parseJson<JobOptionsSnapshot>(row.options, {
			username: "",
			web: false,
			twitter: false,
			years: 7,
			json: false,
			provider: "auto",
			model: "",
			subjectName: "",
		}),
		limits: parseJson<JobLimitsSnapshot>(row.limits, {}),
		startedAt: row.started_at,
		updatedAt: row.updated_at,
		completedAt: row.completed_at,
		reportFile: row.report_file,
		brief: row.brief,
		error: row.error,
		abortReason: row.abort_reason,
		retryOf: row.retry_of,
		logs,
	};
}

/**
 * Open (or create) the job database at `path`. Pass ":memory:" in tests.
 * WAL keeps the append-heavy log writes cheap and survives a crash without
 * losing committed rows.
 */
export function openJobStore(path: string): JobStore {
	const db = new Database(path, { create: true });
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA synchronous = NORMAL;");
	db.exec(`
		CREATE TABLE IF NOT EXISTS jobs (
			id TEXT PRIMARY KEY,
			status TEXT NOT NULL,
			options TEXT NOT NULL,
			limits TEXT NOT NULL,
			started_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			completed_at TEXT,
			report_file TEXT,
			brief TEXT,
			error TEXT,
			abort_reason TEXT,
			retry_of TEXT
		);
	`);
	db.exec(`
		CREATE TABLE IF NOT EXISTS job_logs (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			job_id TEXT NOT NULL,
			at TEXT NOT NULL,
			kind TEXT NOT NULL,
			message TEXT NOT NULL
		);
	`);
	db.exec("CREATE INDEX IF NOT EXISTS idx_job_logs_job ON job_logs(job_id, seq);");

	const insertJob = db.prepare(`
		INSERT INTO jobs (id, status, options, limits, started_at, updated_at,
			completed_at, report_file, brief, error, abort_reason, retry_of)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const insertLog = db.prepare(
		"INSERT INTO job_logs (job_id, at, kind, message) VALUES (?, ?, ?, ?)",
	);
	const selectJob = db.prepare<JobRow, [string]>("SELECT * FROM jobs WHERE id = ?");
	const selectJobs = db.prepare<JobRow, []>("SELECT * FROM jobs ORDER BY started_at DESC");
	const selectLogs = db.prepare<LogRow, [string, number]>(
		"SELECT at, kind, message FROM job_logs WHERE job_id = ? ORDER BY seq ASC LIMIT ?",
	);
	const interruptJob = db.prepare(
		`UPDATE jobs
		 SET status = 'interrupted',
		     error = COALESCE(error, ?),
		     updated_at = ?
		 WHERE status IN ('queued', 'running')`,
	);

	const logsFor = (id: string, limit = 5000): JobLogEntry[] =>
		selectLogs.all(id, limit).map((row) => ({ at: row.at, kind: row.kind, message: row.message }));

	return {
		createJob(record) {
			insertJob.run(
				record.id,
				record.status,
				JSON.stringify(record.options),
				JSON.stringify(record.limits),
				record.startedAt,
				record.updatedAt,
				record.completedAt,
				record.reportFile,
				record.brief,
				record.error,
				record.abortReason,
				record.retryOf,
			);
		},

		updateJob(id, patch) {
			const sets: string[] = [];
			const values: Array<string | null> = [];
			for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
				const value = patch[key as keyof JobPatch];
				if (value === undefined) continue;
				sets.push(`${column} = ?`);
				values.push(value);
			}
			if (sets.length === 0) return;
			// Column names come from the constant allowlist above, never input.
			db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
		},

		appendLog(id, entry) {
			insertLog.run(id, entry.at, entry.kind, entry.message);
		},

		getJob(id) {
			const row = selectJob.get(id);
			return row ? rowToRecord(row, logsFor(id)) : null;
		},

		listJobs(opts = {}) {
			return selectJobs.all().map((row) =>
				rowToRecord(row, opts.withLogs ? logsFor(row.id, opts.logLimit) : []),
			);
		},

		logsFor,

		markUnfinishedInterrupted(reason) {
			const result = interruptJob.run(reason, new Date().toISOString());
			return Number(result.changes ?? 0);
		},

		close() {
			db.close();
		},
	};
}
