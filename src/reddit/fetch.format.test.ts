/**
 * formatForLLM rendering contract — the four item sections (deleted/active
 * posts and comments) share one renderItem helper after the refactor; this
 * pins the exact line shapes it must keep producing: the
 * `[date] r/sub [⚠️ MEME SUB] | text` header, the `Body:` line, and the
 * indented [THREAD CONTEXT] block.
 */

import { describe, expect, test } from "bun:test";
import {
	enrichWithThreadContext,
	formatForLLM,
	type ContextualizedComment,
	type ContextualizedPost,
	type DeepFetchResult,
	type ThreadContext,
} from "./fetch.ts";

function threadContext(overrides: Partial<ThreadContext> = {}): ThreadContext {
	return {
		post_title: "fixture thread",
		post_selftext: "op text",
		post_author: "op",
		post_subreddit: "fixture",
		post_created_utc: 1600000000,
		post_url: "https://example.com",
		parent_comments: [{ author: "parent", body: "parent body", depth: 0 }],
		is_meme_subreddit: false,
		subreddit_description: "",
		...overrides,
	};
}

const RESULT: DeepFetchResult = {
	posts: [
		{
			id: "p1",
			title: "deleted title",
			selftext: "[deleted]",
			author: "fixture",
			subreddit: "fixture",
			created_utc: 1600000000,
			score: 1,
			num_comments: 0,
			url: "",
			permalink: "/r/fixture/comments/p1/x/",
			is_deleted: true,
			is_removed: false,
			source: "test",
		},
		{
			id: "p2",
			title: "active title",
			selftext: "active body text",
			author: "fixture",
			subreddit: "fixture",
			created_utc: 1600000500,
			score: 1,
			num_comments: 0,
			url: "",
			permalink: "/r/fixture/comments/p2/x/",
			is_deleted: false,
			is_removed: false,
			source: "test",
		},
	],
	comments: [
		{
			id: "c1",
			body: "meme comment",
			author: "fixture",
			subreddit: "memes",
			created_utc: 1600001000,
			score: 1,
			permalink: "/r/memes/comments/p1/x/c1/",
			link_id: "t3_p1",
			is_deleted: false,
			is_removed: false,
			source: "test",
		},
	],
	username: "fixturefmt",
	fetched_at: "2026-12-04T00:00:00.000Z",
	years_covered: 1,
	date_range: { earliest: 1600000000, latest: 1600001000 },
	stats: {
		total_posts: 2,
		total_comments: 1,
		deleted_posts: 1,
		deleted_comments: 0,
		removed_posts: 0,
		removed_comments: 0,
	},
};

test("prioritized posts and comments with the same bare ID both receive a thread request", async () => {
	const originalFetch = globalThis.fetch;
	const requested: string[] = [];
	globalThis.fetch = Object.assign(async (url: string | URL | Request) => {
		requested.push(String(url));
		return Response.json([]);
	}, { preconnect: originalFetch.preconnect });
	try {
		await enrichWithThreadContext({
			...RESULT,
			posts: [RESULT.posts[0]],
			comments: [{ ...RESULT.comments[0], id: RESULT.posts[0].id, link_id: "t3_p2" }],
		}, 2);
		expect(requested.map((url) => new URL(url).pathname)).toEqual([
			"/r/fixture/comments/p1/_.json", "/r/memes/comments/p2/_.json",
		]);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

describe("formatForLLM", () => {
	test("renders sections, meme flags, body lines, and thread context blocks", () => {
		const ctxPosts: ContextualizedPost[] = [
			{ ...RESULT.posts[0], thread_context: threadContext({ is_meme_subreddit: true }) },
			{ ...RESULT.posts[1], thread_context: threadContext() },
		];
		const ctxComments: ContextualizedComment[] = [
			{ ...RESULT.comments[0], thread_context: threadContext({ is_meme_subreddit: true }) },
		];

		const out = formatForLLM(RESULT, {
			maxItems: 10,
			contextualizedPosts: ctxPosts,
			contextualizedComments: ctxComments,
		});

		// Deleted post: irony flag inserted between subreddit and pipe; the
		// [deleted] selftext must NOT produce a Body: line.
		expect(out).toContain(`[2020-09-13] r/fixture [⚠️ MEME SUB] | deleted title`);
		expect(out).not.toContain(`Body: [deleted]`);

		// Active post: no meme flag, selftext becomes a Body: line.
		expect(out).toContain(`[2020-09-13] r/fixture| active title`);
		expect(out).toContain(`  Body: active body text`);

		// Active comment from a meme sub: flag + body inline.
		expect(out).toContain(`[2020-09-13] r/memes [⚠️ MEME SUB] | meme comment`);

		// Section headers and the indented context block.
		expect(out).toContain(`--- DELETED/REMOVED POSTS (1) ---`);
		expect(out).toContain(`--- ACTIVE POSTS (1) ---`);
		expect(out).toContain(`--- ACTIVE COMMENTS (1, showing up to 10) ---`);
		expect(out).toContain(`  [THREAD CONTEXT]`);
		expect(out).toContain(`  Thread comments (for context):`);

		// r/memes is flagged in the top-subreddit breakdown and the irony warning.
		expect(out).toContain(`r/memes(1)⚠️`);
		expect(out).toContain(`- r/memes (1 posts/comments) — be skeptical of literal interpretations`);
	});

	test("includeThreadContext: false drops the context blocks but keeps the flags", () => {
		const out = formatForLLM(RESULT, {
			maxItems: 10,
			includeThreadContext: false,
			contextualizedComments: [{ ...RESULT.comments[0], thread_context: threadContext({ is_meme_subreddit: true }) }],
		});
		expect(out).toContain(`[⚠️ MEME SUB]`);
		expect(out).not.toContain(`[THREAD CONTEXT]`);
	});
});
