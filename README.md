# OSINT AI

Open this checkout with Codex, Pi or another coding agent and point it at [AGENTS.md](AGENTS.md). Bun runs the scripts. The agent reviews evidence and writes the analysis.

```sh
bun install
bun run download USERNAME
```

The optional second argument is a start date like `2025-01-01`. JSONL parts go into `runs/USERNAME/raw/`. The first download creates a draft case. Review it before rendering. Archive availability varies and later downloads preserve existing case edits.

Try the complete fictional case offline after installation.

```sh
bun run import demo examples/northbank.json
bun run validate runs/demo/case.json
bun run report runs/demo/case.json
```

Open `runs/demo/report.html` in a browser. The file embeds all evidence, scripts and fonts. Keep private material in the ignored runs directory.

## Local archive workflow

```sh
bun run import review posts.jsonl comments.jsonl
bun run search review
bun run search review "example phrase"
bun run search review "example after:2024-01-01 sub:AskReddit"
bun run search review --fts 'example* OR phrase'
bun run search review :conflicts-summary
bun run search review :conflicts
bun run scan review
bun run include review ID1 ID2
bun run validate runs/review/case.json
bun run report runs/review/case.json
```

Replace ID1 and ID2 with search result IDs. JSONL imports stream into a per-run SQLite full-text index. The draft starts with up to 24 ranked records. If every record is filtered, it shows a sample of those instead. The search command pages 20 results at a time; plain queries match exact phrases, `--fts` accepts raw FTS5 syntax, and `after:`/`before:`/`sub:` filter by date or subreddit. Match results show a context snippet around the match. `bun run scan review` lists bounded email and handle leads from the index; it is a lead list, not evidence. See AGENTS.md for checkpoints and review instructions. Complete case JSON imports bypass indexing.

Use `bun run benchmark posts.jsonl comments.jsonl` to measure initial indexing, an unchanged checkpoint check and ranked selection in a temporary database. This excludes network, coverage aggregation and report generation.
