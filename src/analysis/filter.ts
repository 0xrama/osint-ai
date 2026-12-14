/**
 * Heuristic comment relevance pre-filter for the deep-analysis pipeline.
 *
 * Removes clearly uninformative items (empty, very short, pure URLs,
 * bot patterns, single-word fillers) before the domain sub-agents run.
 * Deleted/removed items with meaningful body text are kept — deleted
 * content is often the most revealing.
 */


import type { FilteredItem } from "../types.ts";

type RedditPost = Omit<FilteredItem, "body" | "type"> & { selftext: string };
type RedditComment = Omit<FilteredItem, "type">;

// ── Heuristic filter ─────────────────────────────────────────────────────

const URL_ONLY_RE = /^https?:\/\/\S+$/;
const BOT_NAMES = new Set([
	"automoderator", "autobot", "bot", "modbot", "remindmebot",
	"wiki-bot", "wikipedia-bot", "youtubebot", "imagebot",
]);
const FILLERS = new Set(["yes", "no", "lol", "lmao", "ok", "true", "same", "this", "thanks", "agreed", "exactly", "indeed", "wow", "damn", "nice", "cool"]);

/**
 * Heuristic pre-filter.
 * Removes items that are clearly uninformative without LLM involvement.
 * Keeps deleted/removed items that still have meaningful body text
 * (unlike the paper, which filters them — deleted content is often the most revealing).
 */
export function heuristicFilter(
	posts: RedditPost[],
	comments: RedditComment[],
): FilteredItem[] {
	const kept: FilteredItem[] = [];

	const keep = (item: RedditPost | RedditComment, type: "post" | "comment", body: string, title?: string, url?: string) => {
		if (item.author && BOT_NAMES.has(item.author.toLowerCase())) return;
		const text = body?.trim() ?? "";
		if (!title?.trim() && (!text || text === "[deleted]" || text === "[removed]")) return;
		if (type === "comment" && (text.length <= 3 || URL_ONLY_RE.test(text) || FILLERS.has(text.toLowerCase()))) return;

		// Only project kept items, preserving untrimmed text for citations.
		kept.push({
			id: item.id,
			type,
			subreddit: item.subreddit,
			author: item.author,
			created_utc: item.created_utc,
			body,
			title,
			is_deleted: item.is_deleted,
			is_removed: item.is_removed,
			score: item.score,
			permalink: item.permalink,
			url,
			source: item.source,
		});
	};

	for (const p of posts) keep(p, "post", p.selftext, p.title, p.url);
	for (const c of comments) keep(c, "comment", c.body);

	// Sort kept items chronologically (newest first)
	kept.sort((a, b) => b.created_utc - a.created_utc);

	return kept;
}
