/**
 * Downloader contract tests — pin the behavior of the merged
 * `downloadStreamImpl` (both archive providers) after it replaced the two
 * near-duplicate stream functions:
 *
 *   - ascending-timestamp pagination with part-file resume (Arctic Shift)
 *   - provider fallback when Arctic returns no data, PullPush id-dedup and
 *     time-window filtering
 *   - a scan-budget stop propagates as ScanAbortedError instead of silently
 *     reading as "no data" (gotcha 13)
 *
 * The global `fetch` is routed per test; nothing touches the network. Run via
 * `bun run test` (same mock-isolation caveat as the other fetch stubs).
 */

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RunControl, ScanAbortedError, runWithControl } from "../runtime/run-control.ts";
import { downloadUser } from "./download.ts";

const realFetch = globalThis.fetch;

const ARCTIC_MIN = "arctic-shift.photon-reddit.com/api/utils/min";
const ARCTIC_POSTS = "arctic-shift.photon-reddit.com/api/posts/search";
const PULLPUSH_SUBMISSION = "api.pullpush.io/reddit/search/submission/";

function jsonResponse(body: unknown): Response {
	return {
		status: 200,
		ok: true,
		headers: new Headers(),
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as unknown as Response;
}

/** Route by URL substring; each route is `[urlIncludes, handler(url)]`. */
function routeFetch(routes: [string, (url: string) => unknown][]): void {
	globalThis.fetch = (async (input: any) => {
		const url = String(input);
		for (const [needle, handler] of routes) {
			if (url.includes(needle)) return jsonResponse(handler(url));
		}
		throw new Error(`unstubbed fetch: ${url}`);
	}) as typeof fetch;
}

async function tmpDir(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), "osint-download-test-"));
}

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("downloadUser", () => {
	test("Arctic stream paginates by ascending timestamp and resumes the existing part file", async () => {
		const dir = await tmpDir();
		const file = path.join(dir, "u_exampledl_posts_part01.jsonl");
		// A previous run stopped after one item at created_utc=1600000000.
		await fs.writeFile(file, `${JSON.stringify({ id: "old", created_utc: 1600000000 })}\n`);

		// Serve everything at/after the resume cursor in one page, then nothing.
		routeFetch([
			[ARCTIC_MIN, () => ({ data: "2020-01-01" })],
			[ARCTIC_POSTS, (url) => {
				const after = Number(new URL(url).searchParams.get("after"));
				return { data: after <= 1600000001 ? [{ id: "new", created_utc: 1600000100 }] : [] };
			}],
		]);

		const messages: string[] = [];
		await downloadUser("exampledl", { dir, comments: false }, (m) => messages.push(m));

		// The resume must have continued part01 (append, not a new part).
		const files = (await fs.readdir(dir)).sort();
		expect(files).toEqual(["u_exampledl_posts_part01.jsonl"]);
		const lines = (await fs.readFile(file, "utf-8")).trim().split("\n").map((l) => JSON.parse(l));
		expect(lines.map((l) => l.id)).toEqual(["old", "new"]);
		// Totals count the resumed item plus the new one.
		expect(messages.some((m) => m.includes("2 post(s)"))).toBe(true);
	});

	test("empty Arctic falls back to PullPush, which dedups ids and enforces the time window", async () => {
		const dir = await tmpDir();

		routeFetch([
			[ARCTIC_MIN, () => ({ data: "2020-01-01" })],
			[ARCTIC_POSTS, () => ({ data: [] })],
			[PULLPUSH_SUBMISSION, () => ({
				data: [
					{ id: "pp1", created_utc: 1600000000 }, // in window
					{ id: "pp1", created_utc: 1600000005 }, // duplicate id — dropped
					{ id: "old", created_utc: 1000 }, // before startMs — dropped
				],
			})],
		]);

		const messages: string[] = [];
		await downloadUser("exampledl", { dir, comments: false }, (m) => messages.push(m));

		const file = path.join(dir, "u_exampledl_posts_part01.jsonl");
		const lines = (await fs.readFile(file, "utf-8")).trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0]).id).toBe("pp1");
		expect(messages.some((m) => m.includes("falling back to PullPush"))).toBe(true);
	});

	test("Arctic pagination dedups the inclusive boundary item", async () => {
		const dir = await tmpDir();
		routeFetch([
			[ARCTIC_MIN, () => ({ data: "2020-01-01" })],
			[ARCTIC_POSTS, (url) => {
				const after = Number(new URL(url).searchParams.get("after"));
				if (after <= 1600000000) {
					return { data: [{ id: "dup", created_utc: 1600000000 }, { id: "new", created_utc: 1600000100 }] };
				}
				if (after <= 1600000100) return { data: [{ id: "new", created_utc: 1600000100 }] };
				return { data: [] };
			}],
		]);

		await downloadUser("exampledl", { dir, comments: false });

		const file = path.join(dir, "u_exampledl_posts_part01.jsonl");
		const lines = (await fs.readFile(file, "utf-8")).trim().split("\n").map((line) => JSON.parse(line));
		expect(lines.map((line) => line.id)).toEqual(["dup", "new"]);
	});

	test("multi-part resume totals include every existing part", async () => {
		const dir = await tmpDir();
		const part1 = path.join(dir, "u_exampledl_posts_part01.jsonl");
		const part2 = path.join(dir, "u_exampledl_posts_part02.jsonl");
		await fs.writeFile(part1, `${JSON.stringify({ id: "old1", created_utc: 1600000000 })}\n`);
		await fs.writeFile(part2, `${JSON.stringify({ id: "old2", created_utc: 1600000001 })}\n`);

		routeFetch([
			[ARCTIC_MIN, () => ({ data: "2020-01-01" })],
			[ARCTIC_POSTS, (url) => {
				const after = Number(new URL(url).searchParams.get("after"));
				return after <= 1600000100 ? { data: [{ id: "new", created_utc: 1600000100 }] } : { data: [] };
			}],
		]);

		const messages: string[] = [];
		await downloadUser("exampledl", { dir, comments: false }, (message) => messages.push(message));

		const lines = (await fs.readFile(part2, "utf-8")).trim().split("\n").map((line) => JSON.parse(line));
		expect(lines.map((line) => line.id)).toEqual(["old2", "new"]);
		expect(messages.some((message) => message.includes("3 post(s)"))).toBe(true);
	});

	test("resume repairs a truncated final JSONL line before appending", async () => {
		const dir = await tmpDir();
		const file = path.join(dir, "u_exampledl_posts_part01.jsonl");
		await fs.writeFile(file, `${JSON.stringify({ id: "old", created_utc: 1600000000 })}\n{"id":"partial"`);

		routeFetch([
			[ARCTIC_MIN, () => ({ data: "2020-01-01" })],
			[ARCTIC_POSTS, (url) => {
				const after = Number(new URL(url).searchParams.get("after"));
				return after <= 1600000100 ? { data: [{ id: "new", created_utc: 1600000100 }] } : { data: [] };
			}],
		]);

		await downloadUser("exampledl", { dir, comments: false });

		const lines = (await fs.readFile(file, "utf-8")).trim().split("\n").map((line) => JSON.parse(line));
		expect(lines.map((line) => line.id)).toEqual(["old", "new"]);
	});

	test("a budget stop propagates as ScanAbortedError, not silent empty data", async () => {
		const dir = await tmpDir();
		routeFetch([[ARCTIC_MIN, () => ({ data: "2020-01-01" })]]);

		const control = new RunControl({ maxOutboundRequests: 1 });
		let error: unknown;
		try {
			await runWithControl(control, () => downloadUser("exampledl", { dir, comments: false }));
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("outbound-budget");
		control.dispose();
	});
});
