/**
 * SQLite job store: the durability contract behind the scan console.
 *
 * The properties that matter in production:
 *   - a job created before a crash is still there, with its options/limits
 *     snapshot intact (so a retry reuses the provider/model/toggles it ran
 *     with) — across an actual close/reopen of the database file;
 *   - unfinished jobs (queued/running) become `interrupted` on boot, never
 *     silently "completed";
 *   - logs are append-only and replayable, and a patch touches only the
 *     mutable columns.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openJobStore, type JobOptionsSnapshot, type JobRecord } from "./job-store.ts";

const dir = mkdtempSync(join(tmpdir(), "osint-jobstore-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OPTIONS: JobOptionsSnapshot = {
	username: "fixtureveil",
	web: true,
	twitter: false,
	years: 7,
	json: false,
	provider: "pi",
	model: "fixture-model",
	subjectName: "Rohan Sharma",
};

function baseJob(id: string, status: JobRecord["status"] = "queued"): Omit<JobRecord, "logs"> {
	const now = new Date().toISOString();
	return {
		id,
		status,
		options: OPTIONS,
		limits: { deadlineMs: 60_000, maxOutboundRequests: 400, maxLlmCalls: 20 },
		startedAt: now,
		updatedAt: now,
		completedAt: null,
		reportFile: null,
		brief: null,
		error: null,
		abortReason: null,
		retryOf: null,
	};
}

describe("job store persistence", () => {
	test("a created job survives close/reopen with its snapshots and logs", () => {
		const path = join(dir, "persist.sqlite");
		let store = openJobStore(path);
		store.createJob(baseJob("job-1", "running"));
		store.appendLog("job-1", { at: "2026-01-01T00:00:00.000Z", kind: "status", message: "Starting scan" });
		store.appendLog("job-1", { at: "2026-01-01T00:00:01.000Z", kind: "progress", message: "[web-sweep] round 1" });
		store.close();

		store = openJobStore(path);
		const job = store.getJob("job-1");
		expect(job).not.toBeNull();
		expect(job!.status).toBe("running");
		expect(job!.options).toEqual(OPTIONS);
		expect(job!.limits).toEqual({ deadlineMs: 60_000, maxOutboundRequests: 400, maxLlmCalls: 20 });
		expect(job!.logs.map((l) => l.message)).toEqual(["Starting scan", "[web-sweep] round 1"]);
		store.close();
	});

	test("updateJob patches only the given columns", () => {
		const store = openJobStore(":memory:");
		store.createJob(baseJob("job-2"));
		store.updateJob("job-2", {
			status: "timed_out",
			abortReason: "deadline",
			error: "Scan deadline exceeded.",
			reportFile: "report_fixtureveil_2026.md",
			completedAt: "2026-01-01T00:05:00.000Z",
		});
		const job = store.getJob("job-2")!;
		expect(job.status).toBe("timed_out");
		expect(job.abortReason).toBe("deadline");
		expect(job.reportFile).toBe("report_fixtureveil_2026.md");
		expect(job.completedAt).toBe("2026-01-01T00:05:00.000Z");
		// Immutable snapshot fields are untouched by a patch.
		expect(job.options).toEqual(OPTIONS);
		store.close();
	});

	test("markUnfinishedInterrupted only touches queued/running and preserves an existing error", () => {
		const store = openJobStore(":memory:");
		store.createJob(baseJob("queued-job", "queued"));
		store.createJob(baseJob("running-job", "running"));
		store.createJob(baseJob("done-job", "completed"));
		store.updateJob("running-job", { error: "original failure" });

		const marked = store.markUnfinishedInterrupted("Server restarted while this scan was in progress.");
		expect(marked).toBe(2);

		expect(store.getJob("queued-job")!.status).toBe("interrupted");
		expect(store.getJob("queued-job")!.error).toContain("Server restarted");
		const running = store.getJob("running-job")!;
		expect(running.status).toBe("interrupted");
		expect(running.error).toBe("original failure");
		expect(store.getJob("done-job")!.status).toBe("completed");
		store.close();
	});

	test("listJobs is newest-first and omits logs unless asked", () => {
		const store = openJobStore(":memory:");
		const older = baseJob("older", "completed");
		older.startedAt = "2026-01-01T00:00:00.000Z";
		const newer = baseJob("newer", "failed");
		newer.startedAt = "2026-01-02T00:00:00.000Z";
		store.createJob(older);
		store.createJob(newer);
		store.appendLog("newer", { at: "2026-01-02T00:00:01.000Z", kind: "error", message: "boom" });

		expect(store.listJobs().map((j) => j.id)).toEqual(["newer", "older"]);
		expect(store.listJobs()[0].logs).toEqual([]);
		expect(store.listJobs({ withLogs: true })[0].logs[0].message).toBe("boom");
		store.close();
	});

	test("retry lineage is stored on the new job", () => {
		const store = openJobStore(":memory:");
		store.createJob(baseJob("source", "interrupted"));
		const retry = baseJob("retry", "queued");
		retry.retryOf = "source";
		store.createJob(retry);
		expect(store.getJob("retry")!.retryOf).toBe("source");
		store.close();
	});
});
