/**
 * Reddit archive JSONL downloader + loader.
 *
 * `downloadUser()` streams a user's posts/comments into JSONL under a data dir
 * (in-process, with progress callbacks); `loadJsonlFiles()` reads them back.
 *
 * Features:
 *   - Streams data from Arctic Shift first, then falls back to PullPush
 *   - Uses Arctic's limit=auto where available; PullPush uses paged author search
 *   - Splits output into files under max-size
 *   - Resumes interrupted downloads
 *   - Respectful rate limiting
 */

import { activeRunControl, combineSignals, sleepUnlessAborted, throwIfScanAborted } from "../runtime/run-control.ts";
import { ioConcurrency, mapPool } from "../analysis/concurrency.ts";
import { createInterface } from "node:readline";
import * as fs from "node:fs/promises";
import * as fsCallback from "node:fs";
import * as path from "node:path";

const ARCTIC = "https://arctic-shift.photon-reddit.com";
const PULLPUSH = "https://api.pullpush.io";
const UA = "osint-ai-downloader/1.0";

type WriteStream = fsCallback.WriteStream;
const createWriteStream = fsCallback.createWriteStream;
const createReadStream = fsCallback.createReadStream;

// ── Types ──────────────────────────────────────────────────────────────────

interface EntityInfo {
	type: "author" | "subreddit";
	name: string;
}

export interface DownloadUserOptions {
	dir: string;
	maxSizeMB?: number;
	maxTotalMB?: number;
	posts?: boolean;
	comments?: boolean;
	resume?: boolean;
	after?: string;
	before?: string;
}

interface DownloadProgress {
	type: "posts" | "comments";
	itemsDownloaded: number;
	currentFile: string;
	currentFileSize: number;
	totalSize: number;
	currentTimestamp: number;
	isDone: boolean;
}

type DownloadSource = "arctic-shift" | "pullpush";

interface DownloadStreamResult {
	itemsDownloaded: number;
	totalSize: number;
	failed: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────

async function fetchJSON(url: string): Promise<any> {
	// One page request = one outbound request against the scan budget.
	const runControl = activeRunControl();
	runControl?.acquireOutbound(url);
	const combined = combineSignals(AbortSignal.timeout(60_000), runControl?.signal);
	try {
		const res = await fetch(url, {
			headers: { "User-Agent": UA },
			signal: combined.signal,
		});
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
		}
		return await res.json();
	} finally {
		combined.dispose();
	}
}

function toTimestamp(dateStr: string): number {
	if (!dateStr) return 0;
	if (/^\d+$/.test(dateStr)) return parseInt(dateStr) * 1000;
	return new Date(dateStr).getTime();
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Backoff/pacing wait. Kept as a named helper only so every wait in this
 *  module is abortable — a cancel must never sit out a 30–45s backoff. */
function sleep(ms: number) {
	return sleepUnlessAborted(ms);
}

function sourceLabel(source: DownloadSource): string {
	return source === "arctic-shift" ? "Arctic Shift" : "PullPush";
}

type RedditRecord = { id?: unknown; created_utc?: unknown; [key: string]: unknown };

function extractPage(data: unknown): RedditRecord[] {
	if (!data || typeof data !== "object" || !("data" in data)) return [];
	const rows = data.data;
	return Array.isArray(rows)
		? rows.filter((row): row is RedditRecord => Boolean(row) && typeof row === "object")
		: [];
}

/** Drop already-seen IDs and items outside the requested time window. */
function filterItems(
	raw: RedditRecord[],
	ctx: { seenIds: Set<string>; startMs: number; endMs: number | null },
): RedditRecord[] {
	return raw.filter((item) => {
		const id = item.id == null ? "" : String(item.id);
		const ts = Number(item.created_utc ?? 0) * 1000;
		if (id && ctx.seenIds.has(id)) return false;
		if (ts < ctx.startMs) return false;
		if (ctx.endMs && ts > ctx.endMs) return false;
		if (id) ctx.seenIds.add(id);
		return true;
	});
}

/** Remove a partially written final JSONL line left by an interrupted run. */
async function repairTrailingLine(file: string): Promise<void> {
	const stat = await fs.stat(file).catch(() => null);
	if (!stat?.size) return;
	const handle = await fs.open(file, "r");
	try {
		const last = Buffer.alloc(1);
		await handle.read(last, 0, 1, stat.size - 1);
		if (last[0] === 0x0a) return;
		let position = stat.size;
		let newline = -1;
		const chunkSize = 64 * 1024;
		while (position > 0 && newline < 0) {
			const start = Math.max(0, position - chunkSize);
			const buffer = Buffer.alloc(position - start);
			await handle.read(buffer, 0, buffer.length, start);
			const index = buffer.lastIndexOf(0x0a);
			if (index >= 0) newline = start + index;
			position = start;
		}
		const tailStart = newline + 1;
		const tail = Buffer.alloc(stat.size - tailStart);
		if (tail.length) await handle.read(tail, 0, tail.length, tailStart);
		let valid = false;
		try {
			JSON.parse(tail.toString("utf8").trim());
			valid = true;
		} catch {
			valid = false;
		}
		if (valid) await fs.appendFile(file, "\n");
		else await fs.truncate(file, tailStart);
	} finally {
		await handle.close();
	}
}

interface ExistingPartsSummary {
	totalBytes: number;
	totalItems: number;
	lastTimestamp: number | null;
}

/** Seed dedup IDs and totals from every existing part without loading whole files. */
async function scanExistingParts(
	dir: string,
	files: string[],
	lastFile: string,
	seenIds: Set<string>,
): Promise<ExistingPartsSummary> {
	let totalBytes = 0;
	let totalItems = 0;
	let lastTimestamp: number | null = null;
	for (const file of files) {
		const filePath = path.join(dir, file);
		const size = (await fs.stat(filePath).catch(() => ({ size: 0 }))).size;
		totalBytes += size;
		const lines = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
		for await (const line of lines) {
			if (!line.trim()) continue;
			totalItems++;
			try {
				const parsed: unknown = JSON.parse(line);
				if (!parsed || typeof parsed !== "object") continue;
				if ("id" in parsed && parsed.id != null) seenIds.add(String(parsed.id));
				if (file === lastFile && "created_utc" in parsed && parsed.created_utc != null) {
					const ts = Number(parsed.created_utc);
					if (Number.isFinite(ts)) lastTimestamp = ts;
				}
			} catch {
				// Earlier malformed lines are left for the importer to report.
			}
		}
	}
	return { totalBytes, totalItems, lastTimestamp };
}

// ── Find user / earliest activity ─────────────────────────────────────────

async function resolveEntityInfo(
	name: string,
	type: "author" | "subreddit",
): Promise<{ entity: EntityInfo; earliestMs: number }> {
	const entity: EntityInfo = { type, name };

	const minUrl = `${ARCTIC}/api/utils/min?${type}=${encodeURIComponent(name)}&meta-app=download-tool`;
	const minData = await fetchJSON(minUrl);

	if (!minData || minData.data === null) {
		throw new Error(`No ${type} found with name "${name}"`);
	}

	const earliestMs = new Date(minData.data).getTime() - 1;

	// NOTE: we intentionally do NOT query /api/{users,subreddits}/search for the
	// per-entity _meta stats (num_posts / num_comments). Those are a periodically
	// recomputed cache snapshot (see post_stats_updated_at / comment_stats_updated_at
	// in the response) and routinely under-count — e.g. it reports "3 posts, 4
	// comments" for accounts where the posts/search + comments/search endpoints
	// actually return 4 and 20. Trusting it printed a misleading "~N available"
	// line that made a correct download look broken. The authoritative count is
	// whatever we actually fetch from the search endpoints below.
	return { entity, earliestMs };
}

async function resolvePullPushEarliest(
	name: string,
	type: "author" | "subreddit",
): Promise<number> {
	const params = `${type}=${encodeURIComponent(name)}&sort=asc&sort_type=created_utc&size=1`;
	const urls = [
		`${PULLPUSH}/reddit/search/submission/?${params}`,
		`${PULLPUSH}/reddit/search/comment/?${params}`,
	];
	const results = await Promise.allSettled(urls.map((url) => fetchJSON(url)));
	for (const result of results) {
		if (result.status === "rejected") throwIfScanAborted(result.reason);
	}
	const timestamps = results
		.flatMap((result) => result.status === "fulfilled" ? (result.value?.data ?? []) : [])
		.map((item: any) => Number(item?.created_utc ?? 0))
		.filter((ts: number) => ts > 0);
	if (timestamps.length === 0) {
		throw new Error(`No ${type} activity found for "${name}" via PullPush.`);
	}
	return Math.min(...timestamps) * 1000 - 1;
}

async function resolveEntityInfoWithFallback(
	name: string,
	type: "author" | "subreddit",
	onProgress?: (message: string) => void,
): Promise<{ entity: EntityInfo; earliestMs: number }> {
	try {
		return await resolveEntityInfo(name, type);
	} catch (err: any) {
		throwIfScanAborted(err);
		onProgress?.(`[download] Arctic Shift user lookup failed: ${err?.message ?? err}`);
		onProgress?.(`[download] Trying PullPush lookup for earliest activity...`);
		const entity: EntityInfo = { type, name };
		const earliestMs = await resolvePullPushEarliest(name, type);
		return { entity, earliestMs };
	}
}

// ── Download stream ──────────────────────────────────────────────────────

/**
 * Per-archive behavior for downloadStreamImpl(): URL shape, item filtering,
 * pacing, and error tolerance. The two providers differ in exactly these
 * knobs; everything else (part-file rotation, resume, retry budget, progress
 * reporting) is shared machinery.
 */
interface StreamProvider {
	/** Full search URL for one page starting at `afterSec` (bounded by `beforeSec`). */
	buildUrl(entity: EntityInfo, dataType: "posts" | "comments", afterSec: number, beforeSec: number | null): string;
	maxConsecutiveErrors: number;
	backoffMs(consecutive: number): number;
	/** Pacing after a page: "stop" ends the stream, a number sleeps that long, 0 continues. */
	pace(rawCount: number): "stop" | number;
}

const arcticStreamProvider: StreamProvider = {
	buildUrl: (entity, dataType, afterSec, beforeSec) => {
		let url = `${ARCTIC}/api/${dataType}/search?${entity.type}=${encodeURIComponent(entity.name)}`;
		url += `&limit=auto&sort=asc&after=${afterSec}&meta-app=download-tool`;
		if (beforeSec !== null) url += `&before=${beforeSec}`;
		return url;
	},
	maxConsecutiveErrors: 3,
	backoffMs: (n) => Math.min(2000 * Math.pow(2, n), 30_000),
	pace: (rawCount) => (rawCount >= 50 ? 200 + Math.random() * 300 : 0),
};

const pullpushStreamProvider: StreamProvider = {
	buildUrl: (entity, dataType, afterSec, beforeSec) => {
		const pullpushType = dataType === "posts" ? "submission" : "comment";
		let url = `${PULLPUSH}/reddit/search/${pullpushType}/?${entity.type}=${encodeURIComponent(entity.name)}`;
		url += `&size=100&sort=asc&sort_type=created_utc&after=${afterSec}`;
		if (beforeSec !== null) url += `&before=${beforeSec}`;
		return url;
	},
	maxConsecutiveErrors: 5,
	backoffMs: (n) => Math.min(2500 * Math.pow(2, n), 45_000),
	pace: (rawCount) => (rawCount < 100 ? "stop" : 750 + Math.random() * 750),
};

/**
 * Stream one (entity, dataType) into part-rotated JSONL files. Shared by both
 * archives; see StreamProvider for the per-archive knobs. Resume re-opens the
 * last part file and continues from its final timestamp; a scan abort always
 * unwinds instead of burning the retry budget.
 */
async function downloadStreamImpl(
	entity: EntityInfo,
	dataType: "posts" | "comments",
	startMs: number,
	endMs: number | null,
	outputDir: string,
	maxFileSize: number,
	maxTotalSize: number,
	resume: boolean,
	onProgress: (p: DownloadProgress) => void,
	provider: StreamProvider,
): Promise<DownloadStreamResult> {
	const prefix = entity.type === "author" ? "u_" : "r_";
	const safeName = entity.name.replace(/[^a-zA-Z0-9_-]/g, "_");
	const baseName = `${prefix}${safeName}_${dataType}`;

	await fs.mkdir(outputDir, { recursive: true }).catch(() => {});

	const existingFiles: string[] = [];
	if (resume) {
		const dir = await fs.readdir(outputDir).catch(() => []);
		for (const f of dir) {
			if (f.startsWith(baseName) && f.endsWith(".jsonl")) existingFiles.push(f);
		}
		existingFiles.sort();
		// A provider that returned no rows can leave an empty part behind;
		// reuse the same part name on the fallback instead of skipping it.
		for (let index = existingFiles.length - 1; index >= 0; index--) {
			const filePath = path.join(outputDir, existingFiles[index]);
			const size = (await fs.stat(filePath).catch(() => ({ size: 0 }))).size;
			if (size > 0) continue;
			await fs.rm(filePath, { force: true }).catch(() => {});
			existingFiles.splice(index, 1);
		}
	}

	let currentTimestamp = startMs;
	let currentFileIndex = 0;
	let totalBytes = 0;
	let totalItems = 0;
	let currentFileStream: WriteStream | null = null;
	let currentFilePath = "";
	let currentFileBytes = 0;
	const seenIds = new Set<string>();

	if (resume && existingFiles.length > 0) {
		const lastFile = existingFiles[existingFiles.length - 1];
		const lastFilePath = path.join(outputDir, lastFile);
		await repairTrailingLine(lastFilePath);
		const summary = await scanExistingParts(outputDir, existingFiles, lastFile, seenIds);
		totalBytes = summary.totalBytes;
		totalItems = summary.totalItems;
		const lastFileSize = (await fs.stat(lastFilePath).catch(() => ({ size: 0 }))).size;

		if (summary.lastTimestamp !== null) {
			// Resume at the last written second; dedup skips the boundary item.
			currentTimestamp = Math.max(startMs, summary.lastTimestamp * 1000);
			currentFileIndex = existingFiles.length - 1;
			currentFileBytes = lastFileSize;
			currentFilePath = lastFilePath;

			if (lastFileSize >= maxFileSize * 1024 * 1024) {
				// last part is full — start a fresh one on the next write
				currentFileIndex = existingFiles.length;
				currentFileBytes = 0;
				currentFilePath = "";
			} else {
				currentFileStream = createWriteStream(lastFilePath, { flags: "a" });
			}
		} else {
			currentFileIndex = existingFiles.length;
		}
	}

	let consecutiveErrors = 0;
	let failed = false;

	while (true) {
		if (totalBytes >= maxTotalSize * 1024 * 1024) break;

		if (!currentFileStream) {
			currentFileIndex++;
			currentFileBytes = 0;
			currentFilePath = path.join(outputDir, `${baseName}_part${String(currentFileIndex).padStart(2, "0")}.jsonl`);
			const exists = await fs.access(currentFilePath).then(() => true).catch(() => false);
			currentFileStream = createWriteStream(currentFilePath, { flags: exists ? "a" : "w" });
		}

		let data: unknown;
		try {
			const afterSec = Math.floor(currentTimestamp / 1000);
			const beforeSec = endMs ? Math.floor(endMs / 1000) : null;
			data = await fetchJSON(provider.buildUrl(entity, dataType, afterSec, beforeSec));
			consecutiveErrors = 0;
		} catch (err) {
			// A scan abort must stop the download, not burn the retry budget.
			throwIfScanAborted(err);
			consecutiveErrors++;
			if (consecutiveErrors >= provider.maxConsecutiveErrors) {
				failed = true;
				break;
			}
			await sleep(provider.backoffMs(consecutiveErrors));
			continue;
		}

		const raw = extractPage(data);
		if (raw.length === 0) break;
		const write = filterItems(raw, { seenIds, startMs, endMs });

		if (write.length > 0) {
			const lines = write.map((item) => JSON.stringify(item)).join("\n") + "\n";
			const encoded = new TextEncoder().encode(lines);
			currentFileStream.write(encoded);
			currentFileBytes += encoded.length;
			totalBytes += encoded.length;
			totalItems += write.length;

			onProgress({
				type: dataType,
				itemsDownloaded: totalItems,
				currentFile: path.basename(currentFilePath),
				currentFileSize: currentFileBytes,
				totalSize: totalBytes,
				currentTimestamp: Number(write[write.length - 1]?.created_utc ?? 0),
				isDone: false,
			});

			if (currentFileBytes >= maxFileSize * 1024 * 1024) {
				await new Promise<void>((resolve) => currentFileStream!.end(resolve));
				currentFileStream = null;
			}
		}

		const lastItem = raw[raw.length - 1];
		const lastTs = Number(lastItem?.created_utc ?? 0);
		const cursorSec = Math.floor(currentTimestamp / 1000);
		if (write.length > 0 && lastTs >= cursorSec) {
			// Stay on the boundary second so same-second items are not skipped;
			// the shared dedup set drops the item already written.
			currentTimestamp = lastTs * 1000;
		} else {
			currentTimestamp = (Math.max(lastTs, cursorSec) + 1) * 1000;
		}

		const pacing = provider.pace(raw.length);
		if (pacing === "stop") break;
		if (pacing > 0) await sleep(pacing);
	}

	if (currentFileStream) {
		await new Promise<void>((resolve) => currentFileStream!.end(resolve));
	}

	onProgress({
		type: dataType,
		itemsDownloaded: totalItems,
		currentFile: path.basename(currentFilePath),
		currentFileSize: currentFileBytes,
		totalSize: totalBytes,
		currentTimestamp: 0,
		isDone: true,
	});

	return { itemsDownloaded: totalItems, totalSize: totalBytes, failed };
}

// ── Programmatic API ──────────────────────────────────────────────────────

/**
 * Download all posts/comments for a Reddit user as JSONL into opts.dir.
 * Non-blocking; calls onProgress with human-readable status lines.
 */
export async function downloadUser(
	username: string,
	options: DownloadUserOptions,
	onProgress?: (message: string) => void,
): Promise<void> {
	const cleanName = username.replace(/^u\//, "");
	const maxSizeMB = options.maxSizeMB ?? 50;
	const maxTotalMB = options.maxTotalMB ?? 300;
	const wantPosts = options.posts ?? true;
	const wantComments = options.comments ?? true;
	const resume = options.resume ?? true;
	const outputDir = path.resolve(options.dir);

	const entity: EntityInfo = { type: "author", name: cleanName };
	const startMs = options.after
		? toTimestamp(options.after)
		: (await resolveEntityInfoWithFallback(cleanName, "author", onProgress)).earliestMs;
	const endMs = options.before ? toTimestamp(options.before) : null;

	onProgress?.(`[download] Range ${new Date(startMs).toISOString().slice(0, 10)} → ${endMs ? new Date(endMs).toISOString().slice(0, 10) : "now"}`);

	const dataTypes: ("posts" | "comments")[] = [];
	if (wantPosts) dataTypes.push("posts");
	if (wantComments) dataTypes.push("comments");

	const totals: Record<"posts" | "comments", number> = { posts: 0, comments: 0 };
	await mapPool(dataTypes, ioConcurrency(), async (dt) => {
		onProgress?.(`[download] Starting ${dt} via Arctic Shift...`);
		const reportProgress = (source: DownloadSource) => (p: DownloadProgress) => {
			if (p.itemsDownloaded % 500 === 0 || p.isDone) {
				onProgress?.(`[${dt}:${sourceLabel(source)}] ${p.itemsDownloaded} items · ${formatBytes(p.totalSize)}${p.isDone ? " (done)" : ""}`);
			}
		};

		const arctic = await downloadStreamImpl(entity, dt, startMs, endMs, outputDir, maxSizeMB, maxTotalMB, resume, reportProgress("arctic-shift"), arcticStreamProvider);
		if (arctic.itemsDownloaded > 0) {
			totals[dt] += arctic.itemsDownloaded;
			if (arctic.failed) {
				onProgress?.(`[${dt}] Arctic Shift stopped after ${arctic.itemsDownloaded} item(s); keeping partial archive and not mixing providers for this file.`);
			}
			return;
		}

		onProgress?.(`[${dt}] Arctic Shift returned no data${arctic.failed ? " after repeated errors" : ""}; falling back to PullPush...`);
		const pullpush = await downloadStreamImpl(entity, dt, startMs, endMs, outputDir, maxSizeMB, maxTotalMB, resume, reportProgress("pullpush"), pullpushStreamProvider);
		totals[dt] += pullpush.itemsDownloaded;
		if (pullpush.failed) {
			onProgress?.(`[${dt}] PullPush stopped after ${pullpush.itemsDownloaded} item(s) due repeated errors.`);
		}
	});

	onProgress?.(`[download] Complete → ${outputDir} (${totals.posts.toLocaleString()} post(s), ${totals.comments.toLocaleString()} comment(s))`);
}

// ── JSONL loading / analysis ──────────────────────────────────────────────

/** Read JSONL files for a user and return parsed records. */
export async function loadJsonlFiles(
	dir: string,
	username: string,
	dataType: "posts" | "comments",
): Promise<any[]> {
	const prefix = `u_${username.replace(/[^a-zA-Z0-9_-]/g, "_")}_${dataType}`;
	const files = (await fs.readdir(dir).catch(() => []))
		.filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl"))
		.sort();

	const allItems: any[] = [];
	for (const file of files) {
		const content = await fs.readFile(path.join(dir, file), "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		for (const line of lines) {
			try {
				allItems.push(JSON.parse(line));
			} catch {
				// skip malformed lines
			}
		}
	}
	return allItems;
}
