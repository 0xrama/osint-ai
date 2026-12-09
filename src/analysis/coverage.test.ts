/**
 * Coverage ledger: the report's honest "what was actually checked" table.
 *
 * The property under test is the wording/separation itself — "checked and
 * found nothing" must be distinguishable at a glance from "rate-limited",
 * "timed out" and "not checked". A regression that collapses two of those
 * into one status is a production correctness bug (an unknown area would read
 * as a clean one), not a cosmetic one.
 */

import { describe, expect, test } from "bun:test";
import {
	CoverageLedger,
	coverageStatusFromAbort,
	coverageStatusFromChecks,
	coverageStatusLabel,
	renderCoverageBlock,
	type CoverageEntry,
} from "./coverage.ts";

describe("CoverageLedger", () => {
	test("records entries in pass order and replaces on re-record", () => {
		const ledger = new CoverageLedger();
		ledger.record("sweep", "Web sweep", "completed", "3 bridges");
		ledger.record("github", "GitHub pass", "checked-empty");
		ledger.record("sweep", "Web sweep", "partial", "stopped after 2 of 6 queries");
		const entries = ledger.list();
		expect(entries.map((e) => e.pass)).toEqual(["sweep", "github"]);
		expect(entries[0].status).toBe("partial");
		expect(entries[0].detail).toBe("stopped after 2 of 6 queries");
	});

	test("notChecked marks a pass its turn never came for", () => {
		const ledger = new CoverageLedger();
		ledger.notChecked("deep", "Deep analysis", "scan stopped (deadline) before analysis");
		expect(ledger.list()[0]).toMatchObject({ pass: "deep", status: "not-checked" });
		expect(ledger.complete).toBe(false);
	});

	test("complete is true only when every pass completed or was skipped deliberately", () => {
		const clean = new CoverageLedger();
		clean.record("a", "A", "completed");
		clean.record("b", "B", "checked-empty");
		clean.record("c", "C", "skipped", "toggle off");
		expect(clean.complete).toBe(true);

		for (const bad of ["partial", "rate-limited", "timed-out", "cancelled", "budget-exhausted", "failed", "not-checked"] as const) {
			const ledger = new CoverageLedger();
			ledger.record("a", "A", "completed");
			ledger.record("b", "B", bad);
			expect(ledger.complete).toBe(false);
		}
	});
});

describe("coverageStatusFromChecks", () => {
	test("a fully unanswered pass is FAILED, never checked-empty (outage ≠ clean)", () => {
		// 75 probes, every one a bot wall / network error: the pass ran, but it
		// reached no conclusion at all. Reporting "checked — nothing found" here
		// would turn an outage into a clean bill of health.
		expect(coverageStatusFromChecks({ attempted: 75, unanswered: 75, found: 0 })).toBe("failed");
		expect(coverageStatusFromChecks({ attempted: 10, unanswered: 10, found: 0 })).toBe("failed");
	});

	test("a partially unanswered pass is PARTIAL", () => {
		expect(coverageStatusFromChecks({ attempted: 75, unanswered: 3, found: 0 })).toBe("partial");
		expect(coverageStatusFromChecks({ attempted: 75, unanswered: 3, found: 2 })).toBe("partial");
	});

	test("only a fully answered pass may claim checked-empty or completed", () => {
		expect(coverageStatusFromChecks({ attempted: 75, unanswered: 0, found: 0 })).toBe("checked-empty");
		expect(coverageStatusFromChecks({ attempted: 75, unanswered: 0, found: 2 })).toBe("completed");
	});

	test("nothing to check is a skip, not a result", () => {
		expect(coverageStatusFromChecks({ attempted: 0, unanswered: 0, found: 0 })).toBe("skipped");
	});
});

describe("coverageStatusFromAbort", () => {
	test("maps every abort reason to a distinct honest status", () => {
		expect(coverageStatusFromAbort("deadline")).toBe("timed-out");
		expect(coverageStatusFromAbort("cancelled")).toBe("cancelled");
		expect(coverageStatusFromAbort("outbound-budget")).toBe("budget-exhausted");
		expect(coverageStatusFromAbort("llm-budget")).toBe("budget-exhausted");
	});
});

describe("renderCoverageBlock", () => {
	test("every status renders a phrase that cannot read as 'checked and clean'", () => {
		const phrases = [
			coverageStatusLabel("checked-empty"),
			coverageStatusLabel("partial"),
			coverageStatusLabel("rate-limited"),
			coverageStatusLabel("timed-out"),
			coverageStatusLabel("cancelled"),
			coverageStatusLabel("budget-exhausted"),
			coverageStatusLabel("skipped"),
			coverageStatusLabel("failed"),
			coverageStatusLabel("not-checked"),
		];
		// None of the incomplete outcomes may claim the pass was "checked".
		for (const phrase of phrases.slice(1)) {
			expect(phrase.startsWith("checked")).toBe(false);
		}
		expect(phrases[0]).toContain("checked");
		expect(phrases[0]).toContain("nothing found");
	});

	test("renders a markdown table distinguishing found-nothing from not-checked", () => {
		const entries: CoverageEntry[] = [
			{ pass: "sweep", label: "Web sweep", status: "checked-empty", detail: "12 queries · 0 pages scraped" },
			{ pass: "github", label: "GitHub pass", status: "rate-limited", detail: "GitHub API 403" },
			{ pass: "archive", label: "Wayback archive pass", status: "timed-out", detail: "Scan deadline exceeded." },
			{ pass: "deep", label: "Deep analysis", status: "not-checked", detail: "scan stopped (deadline) before analysis" },
		];
		const block = renderCoverageBlock(entries);
		expect(block).toContain("## Scan Coverage");
		expect(block).toContain("| Web sweep | checked — nothing found |");
		expect(block).toContain("| GitHub pass | stopped early — rate-limited |");
		expect(block).toContain("| Wayback archive pass | stopped early — scan deadline hit |");
		expect(block).toContain("| Deep analysis | not checked |");
		// The preamble states the reading rule explicitly.
		expect(block).toContain('"Checked — nothing found" is a result');
	});

	test("escapes pipes in details so the table cannot be broken", () => {
		const block = renderCoverageBlock([
			{ pass: "x", label: "X", status: "failed", detail: "a|b" },
		]);
		expect(block).not.toMatch(/\| a\|b \|/);
	});

	test("empty ledger renders nothing", () => {
		expect(renderCoverageBlock([])).toBe("");
	});
});
