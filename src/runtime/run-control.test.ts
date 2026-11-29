/**
 * RunControl: the scan-wide cancellation/deadline/budget envelope.
 *
 * These are behavior tests, not implementation tests: they pin the contract
 * every network/LLM leaf relies on — acquire either succeeds or throws a
 * ScanAbortedError carrying WHY the scan stopped, the deadline aborts the
 * signal so in-flight work dies, and the AsyncLocalStorage scope is what makes
 * the control visible without threading it through every call.
 */

import { describe, expect, test } from "bun:test";
import {
	RunControl,
	ScanAbortedError,
	activeRunControl,
	combineSignals,
	defaultScanLimits,
	runWithControl,
	sleepUnlessAborted,
	throwIfScanAborted,
} from "./run-control.ts";

describe("RunControl budgets", () => {
	test("outbound requests are counted and exhaustion throws with the reason", () => {
		const control = new RunControl({ maxOutboundRequests: 2 });
		control.acquireOutbound("a");
		control.acquireOutbound("b");
		let error: unknown;
		try {
			control.acquireOutbound("c");
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("outbound-budget");
		expect(control.aborted).toBe(true);
		expect(control.abortReason).toBe("outbound-budget");
		expect(control.usage().outboundRequests).toBe(2);
		control.dispose();
	});

	test("LLM calls have a separate budget from outbound requests", () => {
		const control = new RunControl({ maxOutboundRequests: 100, maxLlmCalls: 1 });
		control.acquireOutbound("network");
		control.acquireLlm("first");
		expect(() => control.acquireLlm("second")).toThrow(ScanAbortedError);
		expect(control.abortReason).toBe("llm-budget");
		// Outbound usage is untouched by exhausting LLM slots.
		expect(control.usage()).toMatchObject({ outboundRequests: 1, llmCalls: 1 });
		control.dispose();
	});

	test("abort is idempotent — first reason wins", () => {
		const control = new RunControl();
		control.abort("cancelled");
		control.abort("deadline");
		expect(control.abortReason).toBe("cancelled");
		expect(() => control.checkAlive()).toThrow(ScanAbortedError);
		control.dispose();
	});

	test("no limits means unlimited (tests/library callers)", () => {
		const control = new RunControl();
		for (let i = 0; i < 50; i++) control.acquireOutbound();
		for (let i = 0; i < 50; i++) control.acquireLlm();
		expect(control.aborted).toBe(false);
		control.dispose();
	});
});

describe("RunControl deadline", () => {
	test("the timer aborts the signal (hard stop for in-flight work)", async () => {
		const control = new RunControl({ deadlineMs: 25 });
		expect(control.signal.aborted).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(control.signal.aborted).toBe(true);
		expect(control.abortReason).toBe("deadline");
		expect(() => control.acquireOutbound()).toThrow(ScanAbortedError);
		control.dispose();
	});
});

describe("AsyncLocalStorage propagation", () => {
	test("activeRunControl is visible inside the scope and undefined outside", async () => {
		const control = new RunControl();
		expect(activeRunControl()).toBeUndefined();
		const seen = await runWithControl(control, async () => {
			await Promise.resolve();
			return activeRunControl();
		});
		expect(seen).toBe(control);
		expect(activeRunControl()).toBeUndefined();
		control.dispose();
	});

	test("concurrent scopes do not see each other's control", async () => {
		const a = new RunControl();
		const b = new RunControl();
		const [seenA, seenB] = await Promise.all([
			runWithControl(a, async () => {
				await new Promise((r) => setTimeout(r, 5));
				return activeRunControl();
			}),
			runWithControl(b, async () => {
				await new Promise((r) => setTimeout(r, 1));
				return activeRunControl();
			}),
		]);
		expect(seenA).toBe(a);
		expect(seenB).toBe(b);
		a.dispose();
		b.dispose();
	});
});

describe("leaf helpers", () => {
	test("combineSignals aborts when either input aborts, and dispose detaches", () => {
		const local = new AbortController();
		const run = new AbortController();
		const combined = combineSignals(local.signal, run.signal);
		expect(combined.signal.aborted).toBe(false);
		run.abort();
		expect(combined.signal.aborted).toBe(true);
		combined.dispose();

		const local2 = new AbortController();
		const run2 = new AbortController();
		const combined2 = combineSignals(local2.signal, run2.signal);
		local2.abort();
		expect(combined2.signal.aborted).toBe(true);
		combined2.dispose();
	});

	test("throwIfScanAborted maps a raw abort to ScanAbortedError when the scan is stopped", async () => {
		const control = new RunControl();
		const rawAbort = new Error("This operation was aborted");
		rawAbort.name = "AbortError";
		// Not aborted → the raw error is left alone (normal timeout retry).
		expect(() => throwIfScanAborted(rawAbort)).not.toThrow();

		control.abort("deadline");
		await runWithControl(control, async () => {
			expect(() => throwIfScanAborted(rawAbort)).toThrow(ScanAbortedError);
		});
		control.dispose();
	});
});

describe("sleepUnlessAborted", () => {
	test("a full wait elapses when the scan is alive", async () => {
		const control = new RunControl();
		const started = Date.now();
		await sleepUnlessAborted(20, control);
		expect(Date.now() - started).toBeGreaterThanOrEqual(15);
		control.dispose();
	});

	test("cancellation wakes the wait immediately instead of sleeping through it", async () => {
		// The defect this pins: a Retry-After / backoff pause used a plain
		// setTimeout, so a cancelled scan sat in the wait for the full window
		// (30–45s on the Reddit paths) while the worker stayed blocked.
		const control = new RunControl();
		const started = Date.now();
		const sleeping = sleepUnlessAborted(30_000, control);
		setTimeout(() => control.abort("cancelled"), 10);
		let error: unknown;
		try {
			await sleeping;
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("cancelled");
		expect(Date.now() - started).toBeLessThan(2_000);
		control.dispose();
	});

	test("starting a wait on an already-stopped scan throws before any sleep", async () => {
		const control = new RunControl();
		control.abort("outbound-budget");
		await expect(sleepUnlessAborted(30_000, control)).rejects.toThrow(ScanAbortedError);
		control.dispose();
	});

	test("without an active control it is a plain sleep (chat, report listing)", async () => {
		await sleepUnlessAborted(5, undefined);
	});
});

describe("defaultScanLimits", () => {
	test("reads env overrides and falls back to generous defaults", () => {
		const saved = {
			OSINT_SCAN_DEADLINE_MS: process.env.OSINT_SCAN_DEADLINE_MS,
			OSINT_MAX_OUTBOUND_REQUESTS: process.env.OSINT_MAX_OUTBOUND_REQUESTS,
			OSINT_MAX_LLM_CALLS: process.env.OSINT_MAX_LLM_CALLS,
		};
		try {
			delete process.env.OSINT_SCAN_DEADLINE_MS;
			delete process.env.OSINT_MAX_OUTBOUND_REQUESTS;
			delete process.env.OSINT_MAX_LLM_CALLS;
			const defaults = defaultScanLimits();
			expect(defaults.deadlineMs).toBeGreaterThan(0);
			expect(defaults.maxOutboundRequests).toBeGreaterThan(0);
			expect(defaults.maxLlmCalls).toBeGreaterThan(0);

			process.env.OSINT_SCAN_DEADLINE_MS = "1234";
			process.env.OSINT_MAX_OUTBOUND_REQUESTS = "7";
			process.env.OSINT_MAX_LLM_CALLS = "3";
			expect(defaultScanLimits()).toEqual({
				deadlineMs: 1234,
				maxOutboundRequests: 7,
				maxLlmCalls: 3,
			});

			// Garbage/zero values fall back rather than disabling the guard.
			process.env.OSINT_MAX_LLM_CALLS = "0";
			expect(defaultScanLimits().maxLlmCalls).toBeGreaterThan(0);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
