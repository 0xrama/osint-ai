/**
 * Reddit fetcher budget + cancellation contract.
 *
 * Two defects are pinned here, both of which made the scan-wide limits lie:
 *
 *   1. `fetchJSON` charged ONE outbound request before its retry loop. A single
 *      failed call could then issue up to 6 requests (2 backoff retries + 3
 *      Retry-After repeats) for one charged slot — so the budget was blown
 *      fastest exactly when the remote service was pushing back.
 *   2. The Retry-After / backoff waits were plain `setTimeout` sleeps, so a
 *      cancelled scan sat in a 30–45s pause instead of unwinding, keeping the
 *      serialized scan worker (web/scan-worker.ts) blocked on it.
 *
 * `fetchThreadContext` is the seam: it is exported and goes through the same
 * `fetchJSON` retry loop the corpus download uses. The global `fetch` is
 * replaced per test, so nothing touches the network. Same isolation caveat as
 * the other mock tests — run via `bun run test`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { RunControl, ScanAbortedError, runWithControl } from "../runtime/run-control.ts";
import { fetchThreadContext } from "./fetch.ts";

const realFetch = globalThis.fetch;

/** A realistic Reddit permalink to derive the thread id from. */
const PERMALINK = "/r/fixture/comments/abc123/fixture_thread/";

interface FetchCall {
	url: string;
	signal?: AbortSignal | null;
}

/** Install a fake `fetch` that replays the given responses in order (the last
 *  one repeats). Returns the call log so a test can count real attempts. */
function stubFetch(
	responses: Array<{ status: number; headers?: Record<string, string>; body?: unknown }>,
): FetchCall[] {
	const calls: FetchCall[] = [];
	globalThis.fetch = (async (input: any, init?: any) => {
		calls.push({ url: String(input), signal: init?.signal });
		const next = responses.length > 1 ? responses.shift()! : responses[0];
		return {
			status: next.status,
			ok: next.status >= 200 && next.status < 300,
			headers: new Headers(next.headers ?? {}),
			json: async () => next.body ?? [],
			text: async () => JSON.stringify(next.body ?? []),
		} as unknown as Response;
	}) as typeof fetch;
	return calls;
}

const THREAD_BODY = [
	{ data: { children: [{ kind: "t3", data: { title: "fixture title", selftext: "s" } }] } },
	{ data: { children: [{ kind: "t1", data: { body: "parent comment" } }] } },
];

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("fetchJSON retry accounting", () => {
	test("each retry ATTEMPT charges an outbound request", async () => {
		const control = new RunControl({ maxOutboundRequests: 100 });
		// First attempt: HTTP 500 (retryable). Second attempt: the real payload.
		const calls = stubFetch([{ status: 500 }, { status: 200, body: THREAD_BODY }]);
		const ctx = await runWithControl(control, () => fetchThreadContext(PERMALINK, "fixture"));
		expect(ctx?.post_title).toBe("fixture title");
		expect(calls.length).toBe(2);
		// The old code charged 1 for two real requests.
		expect(control.usage().outboundRequests).toBe(2);
		control.dispose();
	});

	test("a retry cannot outrun the budget (the second attempt is refused)", async () => {
		// Budget of one request + a retryable failure ⇒ the retry is the budget
		// stop, not a free extra request.
		const control = new RunControl({ maxOutboundRequests: 1 });
		const calls = stubFetch([{ status: 500 }]);
		let error: unknown;
		try {
			await runWithControl(control, () => fetchThreadContext(PERMALINK, "fixture"));
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("outbound-budget");
		expect(calls.length).toBe(1);
		control.dispose();
	});

	test("the Retry-After wait is abortable — a cancel does not sit out 30s", async () => {
		const control = new RunControl({ maxOutboundRequests: 100 });
		// 429 with a 30s Retry-After: the old code slept the whole window.
		stubFetch([{ status: 429, headers: { "retry-after": "30" } }]);
		const started = Date.now();
		const run = runWithControl(control, () => fetchThreadContext(PERMALINK, "fixture"));
		// Cancel once the request is in flight; the 429 path is then waiting.
		setTimeout(() => control.abort("cancelled"), 20);
		let error: unknown;
		try {
			await run;
		} catch (err) {
			error = err;
		}
		const elapsed = Date.now() - started;
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("cancelled");
		expect(elapsed).toBeLessThan(3_000); // 30s without the fix
		control.dispose();
	});
});
