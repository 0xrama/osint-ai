/**
 * Scan-wide run control: cancellation, deadline, and work budgets.
 *
 * The per-stage pools (`concurrency.ts`) bound how many requests are in
 * flight at once; they say nothing about a scan's TOTAL cost. A scan that
 * wanders (a flaky provider looping, a Firecrawl instance queueing, an
 * account with thousands of chunks) could run unbounded. RunControl is the
 * whole-scan envelope:
 *
 *   - `signal`        — one AbortSignal for the entire scan (operator cancel).
 *   - `deadlineMs`    — wall-clock budget from scan start; a timer aborts the
 *                       signal so in-flight fetches and CLI children stop too.
 *   - `maxOutboundRequests` — every outbound HTTP request (Firecrawl
 *                       search/scrape, GitHub REST, existence probes, Wayback
 *                       CDX, Reddit download, twitter-cli invocations).
 *   - `maxLlmCalls`   — every LLM invocation (provider completions, agent
 *                       steps, JSON-repair retries).
 *
 * Propagation is AsyncLocalStorage, NOT parameter threading: the leaves that
 * must obey the limits (firecrawl.ts, providers/*, the deterministic passes)
 * are called through layers that predate this concept (deps seams, the agent
 * tool loop, mocked tests). ALS reaches all of them — including LLM-owned web
 * tools executed inside an agent loop — without changing a dozen signatures,
 * and it stays correct if scans ever stop being serialized: each concurrent
 * scan carries its own store. Code running outside a scan (chat, report
 * listing) sees no active control and is unlimited.
 *
 * Budget exhaustion and deadline are NOT failures: the pipeline catches
 * ScanAbortedError, stops launching further passes, and assembles a partial
 * report whose coverage table states exactly what was not checked (see
 * analysis/coverage.ts). The distinction between "checked and found nothing"
 * and "never checked" is the point of this module.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** Why a scan stopped early. "cancelled" is operator intent; the rest are
 *  configured limits being honored. */
export type AbortReason = "cancelled" | "deadline" | "outbound-budget" | "llm-budget";

/** Scan-wide limits. `undefined` members mean "no limit"; a RunControl built
 *  from `{}` is unlimited (tests, non-scan callers). */
export interface ScanLimits {
  /** Whole-scan wall-clock deadline in milliseconds. */
  deadlineMs?: number;
  /** Max outbound HTTP requests (each retry attempt counts as one). */
  maxOutboundRequests?: number;
  /** Max LLM invocations (completions, agent steps, repair retries). */
  maxLlmCalls?: number;
}

const ABORT_MESSAGES: Record<AbortReason, string> = {
	cancelled: "Scan cancelled by the operator.",
	deadline: "Scan deadline exceeded.",
	"outbound-budget": "Outbound request budget exhausted.",
	"llm-budget": "LLM call budget exhausted.",
};

/** The error every budgeted leaf throws when the scan must stop. The
 *  pipeline treats it as "stop launching passes, assemble the partial
 *  report" — never as a generic failure. */
export class ScanAbortedError extends Error {
	readonly reason: AbortReason;

	constructor(reason: AbortReason, message?: string) {
		super(message ?? ABORT_MESSAGES[reason]);
		this.name = "ScanAbortedError";
		this.reason = reason;
	}
}

/** Per-scan cancellation + budget state. Create one per scan, pass it into
 *  `runAudit` (opts.control), and the ALS plumbing does the rest. */
export class RunControl {
	readonly startedAtMs = Date.now();
	readonly deadlineMs: number;
	readonly maxOutboundRequests: number;
	readonly maxLlmCalls: number;

	private outboundUsed = 0;
	private llmUsed = 0;
	private reason: AbortReason | null = null;
	private readonly controller = new AbortController();
	private deadlineTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(limits: ScanLimits = {}) {
		this.deadlineMs = limits.deadlineMs ?? Number.POSITIVE_INFINITY;
		this.maxOutboundRequests = limits.maxOutboundRequests ?? Number.POSITIVE_INFINITY;
		this.maxLlmCalls = limits.maxLlmCalls ?? Number.POSITIVE_INFINITY;
		if (Number.isFinite(this.deadlineMs)) {
			// The timer is what makes the deadline HARD: it aborts the signal,
			// which kills in-flight fetches and CLI children immediately rather
			// than at the next phase boundary.
			this.deadlineTimer = setTimeout(() => this.abort("deadline"), this.deadlineMs);
			this.deadlineTimer.unref();
		}
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	get aborted(): boolean {
		return this.reason !== null;
	}

	get abortReason(): AbortReason | null {
		return this.reason;
	}

	/** Idempotent. First reason wins — a cancel racing a deadline reports
	 *  whichever landed first. */
	abort(reason: AbortReason, message?: string): void {
		if (this.reason) return;
		this.reason = reason;
		if (this.deadlineTimer) {
			clearTimeout(this.deadlineTimer);
			this.deadlineTimer = null;
		}
		this.controller.abort(new ScanAbortedError(reason, message));
	}

	/** Throw ScanAbortedError if the scan is already stopped. Call at phase
	 *  boundaries so a pass never STARTS after its budget died. */
	checkAlive(): void {
		if (this.aborted) throw new ScanAbortedError(this.reason ?? "cancelled");
	}

	/** Reserve one outbound request slot. Throws (and marks the scan aborted)
	 *  when the budget is gone, BEFORE the request is issued. */
	acquireOutbound(label = "outbound request"): void {
		this.checkAlive();
		if (this.outboundUsed >= this.maxOutboundRequests) {
			this.abort("outbound-budget");
			throw new ScanAbortedError(
				"outbound-budget",
				`Outbound request budget exhausted (${this.maxOutboundRequests}); stopped before: ${label}`,
			);
		}
		this.outboundUsed++;
	}

	/** Reserve one LLM invocation slot. Same semantics as acquireOutbound. */
	acquireLlm(label = "LLM call"): void {
		this.checkAlive();
		if (this.llmUsed >= this.maxLlmCalls) {
			this.abort("llm-budget");
			throw new ScanAbortedError(
				"llm-budget",
				`LLM call budget exhausted (${this.maxLlmCalls}); stopped before: ${label}`,
			);
		}
		this.llmUsed++;
	}

	/** Usage snapshot for reports/logs — what the scan actually consumed. */
	usage(): { elapsedMs: number; outboundRequests: number; llmCalls: number } {
		return {
			elapsedMs: Date.now() - this.startedAtMs,
			outboundRequests: this.outboundUsed,
			llmCalls: this.llmUsed,
		};
	}

	/** Drop the deadline timer (no-op once fired). Safe to call always. */
	dispose(): void {
		if (this.deadlineTimer) {
			clearTimeout(this.deadlineTimer);
			this.deadlineTimer = null;
		}
	}
}

// ── AsyncLocalStorage propagation ─────────────────────────────────────────

const scanContext = new AsyncLocalStorage<RunControl>();

/** Run `fn` with `control` as the active scan context. Every await chain
 *  started inside sees it via activeRunControl(); code outside a scan sees
 *  undefined and is unlimited. */
export function runWithControl<T>(control: RunControl, fn: () => Promise<T>): Promise<T> {
	return scanContext.run(control, fn);
}

/** The RunControl of the scan we are currently executing inside, if any. */
export function activeRunControl(): RunControl | undefined {
	return scanContext.getStore();
}

// ── Leaf helpers ──────────────────────────────────────────────────────────

/** Combine an abort signal (usually a per-request timeout controller) with
 *  the active scan's signal, so either one aborts the request. `dispose()`
 *  detaches the listeners — the scan signal lives for the whole run and must
 *  not accumulate a listener per request. */
export function combineSignals(
	...signals: Array<AbortSignal | undefined>
): { signal: AbortSignal; dispose: () => void } {
	const live = signals.filter((s): s is AbortSignal => Boolean(s));
	if (live.length === 0) {
		const controller = new AbortController();
		return { signal: controller.signal, dispose: () => {} };
	}
	if (live.length === 1) return { signal: live[0], dispose: () => {} };
	const controller = new AbortController();
	const forward = () => controller.abort();
	let attached = false;
	for (const s of live) {
		if (s.aborted) {
			controller.abort();
			attached = true;
			break;
		}
		s.addEventListener("abort", forward, { once: true });
		attached = true;
	}
	return {
		signal: controller.signal,
		dispose: () => {
			if (attached) for (const s of live) s.removeEventListener("abort", forward);
		},
	};
}

/** Sleep for `ms`, waking IMMEDIATELY (throwing ScanAbortedError) when the
 *  scan stops. Every deliberate wait on a network path — a Retry-After pause,
 *  an exponential backoff, a politeness gap between pages — must use this:
 *  a plain `setTimeout` sleep outlives a cancel and keeps a worker parked for
 *  the whole backoff window after the operator asked it to stop.
 *
 *  With no active control (chat, report listing, tests) it is a plain sleep. */
export async function sleepUnlessAborted(
	ms: number,
	control: RunControl | undefined = activeRunControl(),
): Promise<void> {
	if (!control) {
		await new Promise((resolve) => setTimeout(resolve, ms));
		return;
	}
	control.checkAlive();
	await new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			control.signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		control.signal.addEventListener("abort", finish, { once: true });
	});
	// A sleep cut short by an abort must not look like a completed wait.
	control.checkAlive();
}

/** Rethrow `err` as a ScanAbortedError when it is one, or when the active
 *  scan is aborted (a raw AbortError from a killed fetch/CLI would otherwise
 *  be swallowed by the per-item resilience catches as an ordinary failure). */
export function throwIfScanAborted(err: unknown): void {
	if (err instanceof ScanAbortedError) throw err;
	const control = activeRunControl();
	if (control?.aborted) {
		throw new ScanAbortedError(control.abortReason ?? "cancelled");
	}
}

// ── Defaults ──────────────────────────────────────────────────────────────

function envInt(key: string, fallback: number): number {
	const raw = Number.parseInt(process.env[key] ?? "", 10);
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** Scan-wide limits from env, used when a scan request doesn't override
 *  them. Deliberately generous: the defaults exist to bound runaway scans,
 *  not to trim minutes off healthy ones (typical runs use well under these). */
export function defaultScanLimits(): Required<ScanLimits> {
	return {
		deadlineMs: envInt("OSINT_SCAN_DEADLINE_MS", 60 * 60_000),
		maxOutboundRequests: envInt("OSINT_MAX_OUTBOUND_REQUESTS", 500),
		maxLlmCalls: envInt("OSINT_MAX_LLM_CALLS", 120),
	};
}
