export interface FilteredItem {
	id: string;
	type: "post" | "comment";
	subreddit: string;
	author?: string;
	created_utc: number;
	body: string;
	title?: string; // posts only
	is_deleted: boolean;
	is_removed: boolean;
	score: number;
	permalink?: string;
	url?: string;
	source?: string;
}
