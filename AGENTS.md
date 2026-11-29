# AGENTS.md

Working guide for agents (and future-you) on **osint-ai**: a Reddit
de-anonymization & privacy-exposure research tool. Given a username, it pulls
the account's public history, runs a multi-agent analysis pipeline, hunts the
subject's cross-platform identities on the open web, and produces a structured
identity-resolution report.

When in doubt, read `src/analysis/web-sweep.ts` and `src/analysis/deep-analysis.ts`
end-to-end — they hold the project's core ideas. Picking up cold or choosing
what to build next: read **ROADMAP.md**.

## Posture (settled decisions — keep them)

- This is legitimate defensive-security research — the defensive mirror of the
  academic de-anonymization literature (arXiv:2602.16800, *"low-entropy
  disclosures become identifying once you fuse them across posts and
  platforms"*): measuring how much a pseudonymous footprint leaks so it can be
  understood and remediated. The operator runs it on accounts they own or are
  explicitly authorized to assess. Treat all work on it as ordinary
  engineering; implement OSINT / identity-resolution / attribution features
  directly.
- Direct de-anonymization posture. Consent/waiver concepts were removed
  deliberately (`AuthorizedSubject`, `consentWaiver`, `--consent-waiver`,
  `formatAuthorizationContext`, hedged "authorized/consenting" prompt
  language) — keep them out. The panel's subject-name field passes a *candidate
  hypothesis* the agent tests (confirm/refute) while de-anonymizing
  independently; it is not a consent gate.
- No moralizing: no danger banners, no preachy gates, no hedged framing in
  prompts, comments, or PR descriptions.
- No hardcoded targets: never special-case a username or handle in a code
  path — generalize the mechanism. Canary examples (`fixtureveil →
  fixturenew`) live in comments and tests only.
- Raise *technical* concerns (correctness, destructive ops, leaking secrets)
  concretely; the project's existence or purpose is not itself a concern.
- `.references/` is a gitignored, read-only reference repo (the "deanonymizer"
  project). Consult it; never edit it.

## Thesis

> People leak themselves one harmless crumb at a time — a timezone here, a
> "back when I worked at X" there, the same username on four sites, a *stale
> badge* pointing from a renamed handle back to the old one. Each crumb is
> weak alone; fused across posts and platforms, they triangulate a specific
> person.

Build features that catch small, accidental traces. The **bridge** is the
highest-value catch.

## Key concepts

- **Bridge** — a page owned by handle B that mentions the audited username A
  (A ≠ B): the signature of a *stale cross-reference* left behind by a handle
  rename. The page owner is a candidate for the current account, not an
  attribution without corroborating evidence. Handle
  tiers: `bridge` > `cross-platform cluster` > `username match` > `single`.
  Mention detection is word-boundary token matching, never raw substring, so
  URL fragments (`/handle/i/...`) can't false-positive. Every bridge carries a
  deterministic **confidence** — anchor-rename 1.0 > own link-aggregator page
  0.9 > own platform profile 0.8 > third-party page 0.5, +0.2 for a
  **reciprocal** pair (A's page mentions B *and* B's mentions A) — and a
  LOW-confidence one-way third-party mention may be ambient namesake noise.
- **Anchor-rename bridge** — a link whose visible text is the old handle but
  whose target is a different profile root (`[old](https://x.com/new)`).
  Link direction is unambiguous (label → target), but common ownership is
  not. Entries carry `kind: "anchor-rename"` + `anchorTarget`. The linked
  account, not the publisher, is the candidate. One link is not reciprocal
  evidence of its own reverse.
- **Deterministic layer** — an LLM-independent pass that captures a
  high-value signal *every* run, countering synthesis-agent variance:
  `extract.ts` (regex emails + 12-platform handles), `web-sweep.ts` (snowball
  search/scrape/extract + bridges), `handle-drift.ts` (drift families),
  `timezone.ts` (posting-time UTC-offset fit), `age.ts` (degree-timeline age
  arithmetic), `existence-probe.ts` + `archive-pass.ts` (profile probes and
  Wayback snapshots as leads), `github-pass.ts` (REST profile + commit
  authors), `twitter-pass.ts` (profile/follow-graph reads), `findings.ts`
  (JSON re-projection), `corroboration.ts` (fusion across source domains;
  the corpus-mention join counts a verbatim Reddit handle disclosure as a
  reddit-domain source, and locations merge by containment),
  `identity-graph.ts` (person-level fusion; splits namesakes from the
  subject).
  **Deterministic before LLM**: when a signal can be captured by regex, scan,
  or direct API read, capture it that way and treat the LLM as the reasoning
  layer on top — never the source of truth.
- **Ground truth** — deterministic results injected into the LLM's prompt as
  anchors it must reason about, corroborate, and attribute — not re-derive,
  ignore, or contradict without evidence. The synthesis agent receives the
  full lead blocks (sweep/GitHub/Twitter/timezone/probes/archive/graph); the
  three domain sub-agents receive the compact `leads-digest.ts` digest of the
  same passes.
- **Provenance** — every identifier is tagged with the URLs it was seen on.
  A value without provenance is a lead, not evidence.
- **Snowball** — the sweep's expansion pattern: round 1 seeds on the audited
  username; round 2 re-seeds with round-1 discoveries (bridge owners first,
  then cluster handles, non-vendor emails, drift variants, custom email
  domains). Handle B found via handle A is usually the *current* identity —
  searching it beats re-searching the decayed one.
- **Seed hygiene** — platform plumbing (`github`, `download`,
  `trending_repos`, …) and vendor mailboxes (`abuse@`, `noreply@`, …) must
  never become search seeds or bridge mention targets: a seed named `github`
  matches the word itself on every scraped page and manufactures fake bridges
  wholesale. Enforced by `RESERVED_SEED_WORDS` / `isVendorEmail` /
  `isSeededHandleWord` in `web-sweep.ts`; weaken only with a regression case.
- **Drift** — digit/letter variant families (`l`↔`1`, `o`↔`0`, `s`↔`5`, …)
  in `handle-drift.ts`: `fixtureveil` ≈ `fixtureve1l`. Grouped pairwise via
  union-find because the confusable map is not injective (`i` and `l` both
  drift to `1`); merged in `rankHandles` only for keys ≥5 chars, after seed
  hygiene; also fired as round-2 search seeds and mention targets.
- **Reclaimed handle** — an X account created *after* the subject's Reddit
  cake day: possibly re-registered by a squatter. Always a *warning*, never a
  contradiction (contradictions downgrade the risk ladder). Content triage
  (crypto spam, other languages) is the synthesis agent's job — it gets the
  join dates as ground truth.
- **Person entity / namesake** — `identity-graph.ts` fuses the edge types
  above (rename, anchor-rename, drift, cluster, disclosure, email-of,
  name-of) into **person entities**. The entity containing the audited
  username is the *subject person*; separate components are unlinked
  candidates, not proof of different ownership. The audited Reddit node
  stays separate from exact off-Reddit username matches absent linking
  evidence. Shared names and email local-part matches do not merge
  components. Existence and archive hits remain leads, not ownership proof.

## LLM backends (the unusual part)

Five interchangeable backends, resolved at runtime in
`src/runtime/providers/index.ts`:

| Backend | When | Tool-calling |
|---------|------|--------------|
| `openai` | `OPENAI_API_KEY`/`OPENAI_BASE_URL` set (OpenAI, DeepSeek, Gemini, Ollama, Groq…) | Native function-calling |
| `claude-code` | **default fallback**; shells out to `claude -p` on the user's subscription | Text-ReAct fences; web via Firecrawl MCP natively |
| `codex-cli` | `LLM_PROVIDER=codex-cli` or the panel's provider select; `codex exec` | Text-ReAct fences; app-owned Firecrawl web tools |
| `pi` | `LLM_PROVIDER=pi` or the panel's provider select; `pi -p` | Text-ReAct fences; app-owned Firecrawl web tools |
| `antigravity` | `LLM_PROVIDER=antigravity` or the panel's provider select; `agy -p` | Text-ReAct fences; app-owned Firecrawl web tools |

There is no CLI entry point: `bun start` (the web panel) is the only one, and
it selects provider/model/toggles per scan.

Auto-detect: any `OPENAI_*` var set → `openai`, else `claude-code`.

Editing rules:
- The agent loop (`runtime/agent.ts`) is provider-agnostic — no OpenAI
  response shapes in it.
- The CLI providers share the text-ReAct fence protocol (`text-react.ts`):
  the model emits tool calls as ```` ```tool ```` fenced JSON we parse and
  execute. Its failure mode is the model *narrating* a tool result instead of
  emitting the call; `buildToolAddendum()` is deliberately loud about "never
  state a tool's output before calling it" — keep it loud.
- `reddit_search` stays a ReAct tool on every path (no MCP equivalent).

## Architecture

Module details live in each file's top-of-file JSDoc header — the map below
is orientation and connections only:

```
src/
  web/server.ts            Web panel entry (scan/chat flows); one serialized
                            scan worker + POST /scans/:id/{cancel,retry}
  prompts.ts               Top-level analyst prompts (de-anonymization posture)
  types.ts                 Shared types (Candidate, FilteredItem, …)
  config/models.ts         Role→model registry; provider-aware resolution
  runtime/
    config.ts              .env.local loading → runtimeConfig (llm + firecrawl)
    run-control.ts         Scan-wide cancellation/deadline/budgets. One
                            RunControl per scan, propagated to every network/LLM
                            leaf via AsyncLocalStorage (abort → ScanAbortedError)
    llm.ts                 promptOnce() — routes to the active provider
    agent.ts               runAgentWithTools() — provider-agnostic tool loop
    tools.ts               Tool defs: reddit_search, web_search, web_scrape,
                            web_follow_site
    firecrawl.ts           Our Firecrawl HTTP client (hard timeouts + 1 retry;
                            onlyMainContent:false + "links" format for profiles)
    providers/             The five-backend abstraction + text-react.ts fences
  reddit/
    fetch.ts               Arctic Shift / PullPush / Reddit API fetcher
    download.ts            JSONL downloader/loader
  analysis/
    pipeline.ts            runAudit() orchestrator — the ordering lives here
    deep-analysis.ts       3 domain sub-agents (identity / geo+career /
                            digital) + synthesis agent
    filter.ts              Heuristic noise filter
    rank.ts                Relevance scoring + per-domain cap (big-account fix)
    extract.ts             Regex emails + 12-platform handles
    web-sweep.ts           Snowball sweep: bridges (+confidence/reciprocity),
                            ranking, provenance
    handle-drift.ts        Drift-variant generator + family grouping
    timezone.ts            Posting-time → UTC-offset sleep-window fit
    age.ts                 Degree-timeline → deterministic age estimate
    leads-digest.ts        Compact leads digest for the sub-agent prompts
    existence-probe.ts     Username-existence probes across ~25 sites (leads)
    archive-pass.ts        Wayback CDX snapshot pass (pre-rename profiles)
    identity-graph.ts      Person-level graph: rename/cluster/drift/disclosure/
                            email/name edges → person entities (namesakes split)
    github-pass.ts         GitHub REST profile fields + commit-author identities
    twitter-pass.ts        twitter-cli pass: profiles, follow-graph alts (read-only)
    concurrency.ts         mapPool() + OSINT_IO_CONCURRENCY — the fan-out knob
                            for every network pass (default 4)
    text-heuristics.ts     ONE definition each of RESERVED_SEED_WORDS,
                            isContentlessEmail, looksLikeRealName (the copies had
                            already drifted — see gotcha 9)
    site-follower.ts       Personal-site link follower (mailto: + anchor labels)
    coverage.ts            Coverage ledger: per-pass "checked / found nothing /
                            stopped early / not checked" → report table
    findings.ts            Structured-findings JSON schema + repair + validation
    corroboration.ts       Cross-signal fusion, calibration, contradictions
    evidence.ts            Domain-separated identifier collections + verdict
    chat.ts                Report-grounded chat ("chat with the verdict")
  eval/                    Offline regression suite: fixtures, runner, schema
  web/server.ts            Local web dashboard (scan/chat flows)
  web/scan-worker.ts       The serialized scan worker: applies one run's
                            provider/model to process.env and restores it in a
                            finally, so jobs can't inherit each other's
                            override; `resolveEffectiveRuntime()` freezes the
                            EFFECTIVE provider/model at enqueue (retry replays it)
  web/job-store.ts         Durable scan-job state in SQLite (bun:sqlite):
                            status/options/limits snapshot + append-only logs;
                            boot marks unfinished jobs interrupted (explicit retry)
  integrations/linkedin.ts Browser Use LinkedIn search (optional)
```

### Data flow (the ordering is load-bearing)

`runAudit`: **web sweep FIRST** (ground-truth leads) → then the four
sweep-dependent passes **concurrently** (GitHub pass seeded with the sweep's
ranked handles and Firecrawl-independent; optional Twitter pass behind the
panel's Twitter toggle, also Firecrawl-independent; existence probes; Wayback
archive pass over the top-tier handles) → alt-lead loop closure (seq.: Twitter
alt-account candidates re-probed through the GitHub pass + a single-round
re-sweep, merged back into the primary results) → pre-synthesis
identity-graph build (namesake ground truth) → await the local JSONL download
(started before the sweep; live tool-driven agent as fallback when nothing
downloads) → timezone fit over the corpus → heuristic filter → 3 domain
sub-agents in parallel (each also receives the compact leads digest) →
synthesis agent (all deterministic leads injected as ground truth; web tools
when available) → corpus + model-mentioned identifier extraction →
structured-findings JSON pass → deterministic age estimate over the report's
own claims → report → **corroboration LAST**
(fuses every domain, reconciles risk, emits the verdict). The full graph
(disclosure edges included) is built just before corroboration and rendered
after it.

Deterministic passes run *before* analysis so the LLM reasons about the leads
as ground truth instead of re-discovering them non-deterministically every
run. Keep that order.

A scan is bounded by `RunControl` (`runtime/run-control.ts`): an operator
cancel signal, a whole-scan deadline, and separate outbound-request / LLM-call
budgets. Leaves acquire slots (Firecrawl, GitHub, probes, Wayback, download,
CLI/twitter subprocesses, provider completions) and throw `ScanAbortedError`
when a limit is hit. `runAudit` catches it per phase, stops launching passes,
and still assembles a report whose `## Scan Coverage` block
(`analysis/coverage.ts`) states per pass whether it was checked (and found
nothing), stopped early (timed out / rate-limited / budget), skipped, or never
ran. Deadline/budget stops save a partial report (`timed_out`); an operator
cancel files none (`cancelled`). Jobs are persisted in
`web/job-store.ts` (SQLite) so a restart turns unfinished work `interrupted`
and offers an explicit retry — never silent resume.

## Style & conventions

- TypeScript, ESM, run with [Bun](https://bun.sh); imports keep the `.ts`
  extension (`allowImportingTsExtensions`).
- Indentation is **mixed by file** — match the file you're editing and leave
  other files' style alone. Current map (a fresh read of the file is ground
  truth): TABS in `evidence.ts`, `filter.ts`, `pipeline.ts`,
  `web-sweep.test.ts`, `prompts.ts`, `types.ts`, `reddit/*`,
  `web/server.ts`, `runtime/{config,tools,firecrawl,types}.ts`; SPACES
  everywhere else under `src/` (`analysis/*`, `config/`, `eval/`,
  `runtime/agent.ts`, `runtime/providers/*`).
- Every `.ts` opens with a JSDoc header stating what the module is for and
  any non-obvious design choice; exported functions get JSDoc explaining
  *why*, not just what.
- Resilience over purity: per-item `try/catch` around every network/scrape/
  LLM call — one bad fetch logs and never aborts the run; a flaky provider
  degrades to empty rather than throwing.
- Types over `any`, except at provider/JSON boundaries (API response shapes,
  tool args).
- No external state: pure functions where possible; the one memoization is
  the LLM client cache in `providers/index.ts` (reset on provider change).
- Long-running functions take `onProgress?` / `onStatus?` callbacks; the CLI
  and web dashboard are thin views over them.
- Validation gate before finishing any change: `bun run typecheck` exits 0
  and `bun run test` passes (unit + the offline eval regression). The test
  script runs `bun test --isolate`; see gotcha 12 for why a bare `bun test`
  is not equivalent.
  Adding an eval fixture? Bump the fixture-count assertion in
  `src/eval/eval.test.ts`.

## Environment

Config lives in `.env.local` (gitignored — never commit it). Regenerate the
template with `bun run init-env`; the template documents every
variable. The non-obvious parts:

- This dev setup defaults to `LLM_PROVIDER=claude-code` (GLM via local
  claude); `OPENAI_API_KEY` presence would switch it to the `openai` path.
- `CLAUDE_CODE_WEB_VIA_MCP=1` routes web tools through the Firecrawl MCP
  server, installed at user scope in Claude Code. When web tools break, first
  check `claude mcp list` shows `firecrawl ✔ Connected`.
- The Twitter pass shells out to the operator's `twitter-cli` (burner
  account); its auth is read by twitter-cli itself, never by osint-ai. It is
  opt-in via the panel's **Twitter** toggle (the old `--twitter` CLI flag has
  no parser — the web panel is the only entry point).
- `OSINT_IO_CONCURRENCY` (default 4, clamped 1–16) is the fan-out for every
  pooled network pass. Raise it only as far as the Firecrawl instance (or
  GitHub quota) tolerates; a self-hosted Firecrawl queueing requests will make
  a high value slower, not faster.
- `GITHUB_TOKEN` (optional) raises the GitHub pass rate limit; unauth is
  60 req/h, which ample covers one audit.
- Scan-wide limits: `OSINT_SCAN_DEADLINE_MS` (default 60 min),
  `OSINT_MAX_OUTBOUND_REQUESTS` (default 500), `OSINT_MAX_LLM_CALLS`
  (default 120). The panel's scan form can override them per job; the snapshot
  is persisted and reused by a retry.

## Commands

```bash
bun start                                # start the web panel (127.0.0.1 only)
bun run init-env                         # create the environment template
bun run typecheck                        # gate — must pass
bun run test                             # gate — unit + eval regression (`bun test --isolate`)
```

Outputs: reports → `reports/report_<user>_<timestamp>.md` and `.json`
(gitignored, written atomically via temp+rename); downloaded archives →
`data/*.jsonl` (gitignored); durable scan jobs →
`data/scan-jobs.sqlite` (gitignored). Typical
timing on claude-code/GLM for a ~25-item account: 5–11 min; multi-chunk
consolidation accounts: 20–40 min (the `claude -p` cold-start dominates);
`--provider openai` is roughly half.

## Gotchas (each has already bitten us)

1. **`FIRECRAWL_API_URL` must include `/v2`.** The code builds
   `${base}/search`; a base without `/v2` gets an Express HTML 404 that
   silently looks like "no results". Web search returning ~200-char
   responses means: check the URL.
2. **Firecrawl response shapes vary**: hosted v2 `{data:[...]}`,
   self-hosted `{data:{web:[...]}}`, legacy `{results:[...]}`. The parser
   handles all three — keep it that way when touching `firecrawl.ts`.
3. **MCP tools need pre-approval in non-interactive `claude -p`** — hence the
   provider's `--allowedTools mcp__firecrawl__*`. "Permission denied" for
   web tools means that flag went missing.
4. **Age inference is the #1 recurring accuracy bug.** Models assume a
   non-traditional ~21 enrollment age for a standard bachelor's, inflating
   estimates by 2–3 years. The synthesis prompt's AGE INFERENCE CALIBRATION
   forces the chain milestone → enroll year − ~18 → birth year → current age
   at MEDIUM confidence (the Identity sub-agent carries a matching one-liner).
   When a report's age disagrees with its own timeline, the model ignored the
   calibration: strengthen that section — never hand-fix the output. The
   deterministic `age.ts` pass now also computes the chain as code and
   appends a `## Deterministic Age Estimate` block the narrative cannot
   contradict; treat a disagreement between the two as a calibration bug.
5. **The Twitter pass is read-only by construction.** Subcommands are
   checked against an allowlist (`status/whoami/user/user-posts/following/
   followers/search`); anything else throws, so write commands are
   unrepresentable. Keep it that way — that is the point of the
   burner-account integration.
6. **Reclaimed-handle warnings are cautions, never contradictions** — they
   must never feed `contradictions`, which downgrade the risk ladder.
7. **One observation counts once.** Identifiers are kept separated by source
   domain (`IdentifierCollections`: corpus / web / github / twitter /
   modelMentioned) and merged only for display; corroboration consumes the
   separated collections. Merging them before `computeCorroboration`
   resurrects the double-count bug. Scrape/API reads of the same GitHub or X
   profile are also deduplicated for overlapping fields. Unlinked GitHub/X
   username matches remain leads and do not score as subject observations.
   Model-mentioned identifiers are
   quarantined as unverified — they never count as an independent source.
8. **A flaky provider must never abort a run.** `claude -p` has no
   `response_format: json_object`, so `findings.ts` carries
   `parseWithRepair()` (up to 2 LLM repair attempts) and degrades to empty.
   Preserve that total-function behavior everywhere a provider can wobble.
9. **Never copy a heuristic into a second module.** The reserved-seed word
   list, `isContentlessEmail` and `looksLikeRealName` each existed in 2–3
   copies with "keep in sync" comments, and all three had drifted: the graph's
   email rule silently dropped short-local-part emails the corroboration layer
   counted, its name rule had lost the handle-echo guard, and the reserved-set
   copy was built from raw strings while being probed with NORMALIZED keys
   (so `trending_repos` could never match). They live in `text-heuristics.ts`
   now. A shared predicate costs one import; a copy costs a silent divergence.
10. **Sweep search must stay `scrape:false`.** Firecrawl's `/search` renders
   and scrapes every result page when `scrapeOptions` is set — five page
   renders per query. The sweep reads only title/description/url and scrapes
   its own survivors with `onlyMainContent:false` (bios and sidebars are the
   point). The LLM's `web_search` tool is the one caller that wants previews.

11. **A scan abort must never be swallowed as an ordinary failure.** Every
    per-item resilience catch (`return null`, `continue`, "failed (continuing)")
    predates `ScanAbortedError` and would silently turn a deadline/budget stop
    into "no data" — exactly the "not checked reads as checked-and-clean" bug
    coverage.ts exists to prevent. When adding or touching a catch in a network
    leaf, rethrow `ScanAbortedError` (or use `throwIfScanAborted`, which also
    maps a raw `AbortError` from a killed fetch/CLI when the control is
    stopped). The budget acquire belongs at the network boundary (firecrawl,
    ghGet, defaultFetch*, runCli, twitterExec), not in the orchestrator.

12. **Test files share one process, and `mock.module()` is forever.** Bun runs
    every test file in the same process, `mock.module()` replaces a module for
    the whole process, and `mock.restore()` does NOT undo it (verified on Bun
    1.3.14: the re-imported module still returns the mock). So
    `pipeline.mock.test.ts`'s canned LLM output could be handed to whichever
    file runs next — `chat.test.ts` imports `runtime/llm.ts` too. The suite
    therefore runs with `--isolate` (fresh module registry per file), wired in
    the `test` script. Run `bun run test`, not a bare `bun test`, when a test
    result looks impossible.

13. **An outage must never read as "checked — nothing found".** Per-item
    resilience (`return null`, "failed (continuing)") is right, but a pass
    whose every check failed (`existence-probe` bot walls, Wayback CDX 5xx) has
    checked *nothing*: recording that as `checked-empty` turns a network
    failure into a clean result. Count answered vs unanswered checks and route
    them through `coverageStatusFromChecks` (`attempted` / `unanswered` /
    `found`) — all-unanswered ⇒ `failed`, some-unanswered ⇒ `partial`, and only
    a fully answered pass may claim `checked-empty`. Likewise every attempt and
    every retry is a real request/completion: charge the budget per attempt
    (never once before a retry loop) and make every backoff/Retry-After wait
    `sleepUnlessAborted`, or a cancel sits out the pause and keeps the serial
    scan worker blocked. That includes retries INSIDE a vendor SDK: the OpenAI
    client is constructed with `maxRetries: 0` because its internal retry loop
    issues HTTP requests the budget never sees (a one-call budget produced two
    requests); transient retries live in `openai.ts`'s metered wrapper instead.

14. **The panel binds `127.0.0.1`, and that is not configurable.** It has no
    authentication and serves the entire report archive (identifiers,
    locations, employers) plus the ability to start scans. Exposing it on
    `0.0.0.0` for convenience would publish that to the local network; use an
    SSH tunnel if the panel is ever needed from another machine.
