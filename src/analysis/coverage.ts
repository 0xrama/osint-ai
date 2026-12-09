/**
 * Scan coverage ledger — "what did this scan actually check?"
 *
 * A production report must not let three very different situations look the
 * same:
 *   1. a pass ran and found nothing          → checked-empty
 *   2. a pass ran but was stopped early      → partial / rate-limited
 *   3. a pass never ran at all               → not-checked / skipped
 *      (deadline, budget, cancellation, toggle off, missing prerequisite)
 *
 * The distributed passes already expose their own outcome flags
 * (`GitHubPassResult.rateLimited`, probe outcomes, …) but nothing aggregates
 * them into one verdict-shaped statement. This ledger is that aggregation:
 * the pipeline records one entry per pass as it finishes (or is skipped), and
 * the report renders the ledger as a `## Scan Coverage` table near the end.
 *
 * Entries keep insertion order (the pipeline's pass order), so the table
 * reads chronologically. `record()` replaces an existing entry for the same
 * pass key — callers can update a "running" entry into its final state
 * without bookkeeping.
 */

import type { AbortReason } from "../runtime/run-control.ts";

export type CoverageStatus =
	/** Ran to completion and produced findings. */
	| "completed"
	/** Ran to completion and found nothing — a positive, meaningful result. */
	| "checked-empty"
	/** Ran but stopped before finishing (some inputs unchecked). */
	| "partial"
	/** Stopped early because the remote service pushed back. */
	| "rate-limited"
	/** Stopped because the scan-wide deadline was hit. */
	| "timed-out"
	/** Stopped because the operator cancelled the scan. */
	| "cancelled"
	/** Stopped because the outbound/LLM budget was exhausted. */
	| "budget-exhausted"
	/** Deliberately not run (toggle off, unavailable tool, no prerequisite). */
	| "skipped"
	/** Ran but errored; results are incomplete or absent. */
	| "failed"
	/** Never started — e.g. the scan was already aborted when its turn came. */
	| "not-checked";

export interface CoverageEntry {
	/** Stable key (dedupe/update target), e.g. "github". */
	pass: string;
	/** Human label rendered in the table. */
	label: string;
	status: CoverageStatus;
	/** Short outcome detail (counts, the reason a pass was skipped, …). */
	detail?: string;
}

/** Map a scan abort reason onto the coverage status a cut-short pass gets. */
export function coverageStatusFromAbort(reason: AbortReason): CoverageStatus {
	switch (reason) {
		case "deadline":
			return "timed-out";
		case "cancelled":
			return "cancelled";
		case "outbound-budget":
		case "llm-budget":
			return "budget-exhausted";
	}
}

/** Derive a pass status from its per-check outcomes.
 *
 * A pass that fans out over independent checks (one HTTP GET per platform, one
 * CDX query per URL, …) can come back with every check unanswered — an
 * outage, a bot wall, a DNS failure — and still be perfectly "successful" as a
 * function call. Reporting that as `checked-empty` is the bug this helper
 * exists to prevent: an outage must read as `failed`, a partial outage as
 * `partial`, and only a run where every check actually concluded may claim
 * `checked-empty` (nothing there) or `completed` (found something).
 *
 * `unanswered` counts checks that never reached a conclusion (network error,
 * non-OK HTTP status, unknown marker miss) — NOT checks that concluded
 * "absent", which is a successful, meaningful result. */
export function coverageStatusFromChecks(counts: {
	/** Checks attempted at all (0 means the pass had nothing to do). */
	attempted: number;
	/** Attempted checks that never reached a conclusion. */
	unanswered: number;
	/** Checks that produced a positive finding. */
	found: number;
}): CoverageStatus {
	const { attempted, unanswered, found } = counts;
	if (attempted <= 0) return "skipped";
	if (unanswered <= 0) return found > 0 ? "completed" : "checked-empty";
	if (unanswered >= attempted) return "failed";
	return "partial";
}

/** Human phrase for each status. The wording is the feature: it must be
 *  impossible to read "not checked" as "checked and found nothing". */
export function coverageStatusLabel(status: CoverageStatus): string {
	switch (status) {
		case "completed":
			return "checked — completed";
		case "checked-empty":
			return "checked — nothing found";
		case "partial":
			return "partially checked — stopped early";
		case "rate-limited":
			return "stopped early — rate-limited";
		case "timed-out":
			return "stopped early — scan deadline hit";
		case "cancelled":
			return "stopped early — cancelled";
		case "budget-exhausted":
			return "stopped early — budget exhausted";
		case "skipped":
			return "not checked — skipped for this scan";
		case "failed":
			return "incomplete — pass failed";
		case "not-checked":
			return "not checked";
	}
}

/** Ordered, deduped ledger of pass outcomes for one scan. */
export class CoverageLedger {
	private entries: CoverageEntry[] = [];

	/** Record (or replace) one pass outcome. */
	record(pass: string, label: string, status: CoverageStatus, detail?: string): void {
		const entry: CoverageEntry = { pass, label, status, ...(detail ? { detail } : {}) };
		const index = this.entries.findIndex((e) => e.pass === pass);
		if (index >= 0) this.entries[index] = entry;
		else this.entries.push(entry);
	}

	/** Shorthand for "its turn never came". */
	notChecked(pass: string, label: string, why: string): void {
		this.record(pass, label, "not-checked", why);
	}

	/** True when every recorded pass completed or was deliberately skipped
	 *  (i.e. no pass is distorted by an abort/failure). */
	get complete(): boolean {
		return this.entries.every(
			(e) => e.status === "completed" || e.status === "checked-empty" || e.status === "skipped",
		);
	}

	list(): CoverageEntry[] {
		return [...this.entries];
	}
}

/** Render the ledger as a markdown table. Returns "" for an empty ledger so
 *  callers can append unconditionally. */
export function renderCoverageBlock(entries: CoverageEntry[]): string {
	if (entries.length === 0) return "";
	const lines: string[] = [
		"## Scan Coverage",
		"",
		"Every deterministic/LLM pass this scan attempted, and what it actually",
		"covered. \"Checked — nothing found\" is a result; \"not checked\" /",
		"\"stopped early\" means that area is UNKNOWN, not clean.",
		"",
		"| Pass | Outcome | Detail |",
		"|---|---|---|",
	];
	for (const entry of entries) {
		const detail = (entry.detail ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
		lines.push(`| ${entry.label} | ${coverageStatusLabel(entry.status)} | ${detail || "—"} |`);
	}
	return lines.join("\n");
}
