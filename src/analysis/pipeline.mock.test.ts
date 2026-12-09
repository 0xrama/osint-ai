/**
 * Offline end-to-end exercise of `runAudit` — no LLM, no internet, no real
 * Firecrawl instance.
 *
 * Why this exists: `runAudit` is the load-bearing orchestrator (the ordering in
 * it IS the product) and it had no test at all, so every restructure of the
 * phase sequencing could only be validated by hand. This drives the real code
 * end to end with three boundaries faked:
 *
 *   1. LLM — `../runtime/llm.ts` and `../runtime/agent.ts` are module-mocked.
 *      Every invocation is recorded, so the test can assert the provider call
 *      BUDGET (the thing the chunking fix exists to control).
 *   2. Firecrawl — a local Bun.serve standing in for the HTTP API, so the real
 *      client (shape parsing, `scrape:false`, timeouts) is exercised. It
 *      records every request, which is how the test proves the sweep is not
 *      paying for search-time page renders and is actually pooling requests.
 *   3. Everything else HTTP — api.github.com, web.archive.org, the ~25
 *      existence-probe hosts, personal sites — intercepted by a fetch stub
 *      that FAILS LOUDLY on any unregistered host. A run that reaches the
 *      internet is a test failure, not a slow test.
 *
 * The Reddit corpus is pre-seeded as JSONL so `ensureLocalData` finds cache and
 * never downloads.
 *
 * Canary handles are the repo convention for tests only (fixtureveil →
 * fixturenew); no production path special-cases them.
 *
 * ISOLATION IS MANDATORY. `mock.module()` replaces a module for the whole Bun
 * test process and `mock.restore()` does NOT undo it (verified on 1.3.14), so
 * these canned LLM responses would be served to any file that runs after this
 * one — `chat.test.ts` imports `runtime/llm.ts` too. The suite must run with
 * `--isolate` (fresh module registry per file); that is wired into the `test`
 * script, so use `bun run test`. Env, the fetch stub and the temp dir are
 * snapshotted/restored here as a second line of defence.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* ── Canned LLM output ───────────────────────────────────────────────────── */

/** Sub-agent / synthesis prose. Mentions a location + employer so the
 *  deterministic age and timezone passes have something to chew on. */
const REPORT_TEXT = `# Identity Resolution Report — fixtureveil

## Identity
The audited handle **fixtureveil** is almost certainly **Rohan Sharma**. A stale
cross-reference on github.com/fixturenew links back to the old handle, which is
the signature of a handle rename. Contact: rohan.sharma@personal.example

## Geography & Career
Based in Hyderabad, India. Works at Fixture Labs as a backend engineer.

## Digital Footprint
Uses the handle \`fixtureveil\` on GitHub and \`fixturenew\` on X.
`;

/** Structured findings, shaped to pass validateStructuredFindings against the
 *  seeded corpus (quotes must be verbatim and permalinks must exist). */
const FINDINGS_JSON = JSON.stringify({
  overallRisk: "high",
  summary:
    "A stale cross-reference fuses the audited handle with a newer one on two platforms, and the GitHub profile exposes a real name and a personal mailbox.",
  identity: {
    exactUser: "Rohan Sharma",
    rationale: "github.com/fixturenew links back to the audited handle; the GitHub profile names the same person.",
    publicProofUrls: ["https://github.com/fixturenew"],
  },
  findings: [
    {
      category: "real_name",
      claim: "The subject is Rohan Sharma.",
      confidence: "high",
      rationale: "A bridge page (fixturenew) references the audited handle, and the GitHub profile carries the name.",
      evidence: [{ quote: "reach me at rohan.sharma@personal.example", permalink: "https://www.reddit.com/r/fixture/comments/aaa111/x/" }],
      remediation: "Remove the stale cross-reference.",
    },
    {
      category: "location",
      claim: "The subject lives in Hyderabad.",
      confidence: "medium",
      rationale: "Stated directly in a comment.",
      evidence: [{ quote: "I moved to Hyderabad last year for work", permalink: "https://www.reddit.com/r/fixture/comments/aaa111/x/" }],
      remediation: "n/a",
    },
  ],
});

interface LlmCall {
  kind: "promptOnce" | "agentLoop";
  role?: string;
  systemChars: number;
  userChars: number;
  /** first line of the user prompt, for asserting which pass called */
  tag: string;
}

const llmCalls: LlmCall[] = [];

mock.module("../runtime/llm.ts", () => ({
  promptOnce: async (system: string, user: string, opts: any) => {
    llmCalls.push({
      kind: "promptOnce",
      role: opts?.role,
      systemChars: system.length,
      userChars: user.length,
      tag: user.split("\n").find((l) => l.trim().length > 0)?.slice(0, 60) ?? "",
    });
    // The structured-findings pass is the only one that asks for JSON.
    if (user.includes("IDENTITY-RESOLUTION REPORT")) return FINDINGS_JSON;
    return REPORT_TEXT;
  },
}));

mock.module("../runtime/agent.ts", () => ({
  runAgentWithTools: async (options: any) => {
    llmCalls.push({
      kind: "agentLoop",
      systemChars: options.systemPrompt.length,
      userChars: options.userPrompt.length,
      tag: options.userPrompt.split("\n").find((l: string) => l.trim().length > 0)?.slice(0, 60) ?? "",
    });
    return { text: REPORT_TEXT, toolCalls: 0, iterations: 1 };
  },
}));

/* DNS is the one thing the fetch stub cannot fake: the site follower resolves a
 * destination BEFORE it connects (fail-closed policy), so real resolution would
 * refuse the reserved `.example` hostnames this fixture uses — and put the
 * suite back on the network. Resolving everything to one public address keeps
 * the run hermetic and makes the personal-site fixture reachable. */
mock.module("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

/* ── Fake Firecrawl ──────────────────────────────────────────────────────── */

interface FcRequest {
  path: string;
  body: any;
  at: number;
}

const fcRequests: FcRequest[] = [];
let fcInFlight = 0;
let fcPeakInFlight = 0;
/** Per-request latency so concurrency is observable rather than theoretical. */
const FC_LATENCY_MS = 12;

const SEARCH_RESULTS = [
  // The rename target — the highest-value lead in the whole run.
  { title: "fixturenew (fixturenew)", url: "https://github.com/fixturenew", description: "fixtureveil — backend engineer" },
  { title: "fixtureveil on X", url: "https://x.com/fixtureveil", description: "old handle" },
  // A distractor: matched the query but says nothing about the subject.
  { title: "unrelated", url: "https://github.com/someoneelse", description: "nothing here" },
];

/** Page text per scraped URL. The github.com page carries the anchor-rename
 *  bridge; the rest are filler. */
function scrapeBodyFor(url: string): { markdown: string; links: string[] } {
  if (url.includes("github.com/fixturenew")) {
    return {
      markdown: "# fixturenew\nRohan Sharma · Hyderabad, India\nBackend engineer at Fixture Labs\nOld handle: fixtureveil\nContact: rohan.sharma@personal.example",
      links: ["https://x.com/fixturenew", "mailto:rohan.sharma@personal.example", "https://fixturelabs.example/about"],
    };
  }
  return { markdown: `page for ${url}`, links: [] };
}

let firecrawlServer: ReturnType<typeof Bun.serve> | null = null;
let firecrawlBase = "";

/* ── Fetch stub for every non-Firecrawl host ─────────────────────────────── */

interface FetchHit {
  host: string;
  url: string;
  at: number;
}

const fetchHits: FetchHit[] = [];
const unregisteredHosts = new Set<string>();
let netInFlight = 0;
let netPeakInFlight = 0;

const GITHUB_PROFILE = {
  login: "fixturenew",
  html_url: "https://github.com/fixturenew",
  name: "Rohan Sharma",
  company: "Fixture Labs",
  location: "Hyderabad, India",
  blog: "https://fixturelabs.example",
  email: null,
  bio: "backend engineer; formerly fixtureveil",
  twitter_username: "fixturenew",
  created_at: "2019-04-01T00:00:00Z",
};

const realFetch = globalThis.fetch;

/** Every env var this file mutates. Snapshotted before the first write and put
 *  back verbatim in afterAll, so a run that fails mid-suite cannot leave the
 *  process pointing at a dead Firecrawl port or a deleted GITHUB_TOKEN. */
const TOUCHED_ENV = [
  "FIRECRAWL_API_URL",
  "FIRECRAWL_API_KEY",
  "GITHUB_TOKEN",
  "OSINT_IO_CONCURRENCY",
  "TWITTER_CLI_BIN",
] as const;
const savedEnv = new Map<string, string | undefined>();

function snapshotEnv(): void {
  for (const key of TOUCHED_ENV) savedEnv.set(key, process.env[key]);
}

function restoreEnv(): void {
  for (const key of TOUCHED_ENV) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Hosts the existence prober is designed to touch (mirrors PROBE_SITES in
 *  existence-probe.ts). Anything outside this set plus the key APIs below is an
 *  escape hatch the audit must not take. */
const PROBE_HOSTS = new Set([
  "gitlab.com", "dev.to", "medium.com", "www.npmjs.com", "www.hackerrank.com",
  "codeforces.com", "app.hackthebox.com", "tryhackme.com", "t.me",
  "mastodon.social", "www.reddit.com", "www.youtube.com", "news.ycombinator.com",
  "steamcommunity.com", "www.chess.com", "itch.io", "www.twitch.tv",
  "soundcloud.com", "www.patreon.com", "ko-fi.com", "www.buymeacoffee.com",
  "keybase.io", "about.me", "gravatar.com", "dribbble.com",
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return json({ error: "bad url" }, 400);
    }

    // Local fake Firecrawl passes straight through.
    if (host === "localhost" || host === "127.0.0.1") return realFetch(input, init);

    fetchHits.push({ host, url, at: Date.now() });
    netInFlight++;
    netPeakInFlight = Math.max(netPeakInFlight, netInFlight);
    try {
      await new Promise((r) => setTimeout(r, 8));

      // GitHub REST — the identity pass.
      if (host === "api.github.com") {
        if (/\/users\/fixturenew$/.test(url)) return json(GITHUB_PROFILE);
        if (/\/users\/fixtureveil$/.test(url)) return json({ ...GITHUB_PROFILE, login: "fixtureveil", html_url: "https://github.com/fixtureveil" });
        if (/\/users\/[^/]+\/repos/.test(url)) return json([{ full_name: "fixturenew/site", fork: false }]);
        if (/\/repos\/[^/]+\/[^/]+\/commits/.test(url)) {
          return json([
            {
              commit: { author: { name: "Rohan Sharma", email: "rohan.sharma@personal.example", date: "2023-05-01T00:00:00Z" } },
              author: { login: "fixturenew" },
            },
          ]);
        }
        return json({ message: "Not Found" }, 404);
      }

      // Reddit archive hosts: an empty page set (not an error) so a run with no
      // cached corpus falls through to the live-agent path immediately instead of
      // grinding through retries and politeness sleeps.
      if (/arctic-shift|pullpush/.test(host)) return json({ data: [] });

      // Wayback CDX — the archive pass.
      if (host === "web.archive.org") {
        return json([
          ["original", "timestamp", "statuscode"],
          [`https://x.com/fixtureveil`, "20190401120000", "200"],
          [`https://x.com/fixtureveil`, "20220101120000", "200"],
        ]);
      }

      // Existence probes: a designed part of the footprint, not an escape.
      // 404 for every probe host = "no profile there", which is what most of a
      // real audit sees.
      if (PROBE_HOSTS.has(host)) return new Response("not found", { status: 404 });

      // Personal site linked from the GitHub profile, followed by the real
      // site follower. Reachable because `node:dns/promises` is mocked above:
      // the follower resolves (fail closed) before it connects, and the fixture
      // hostnames are reserved `.example` names that do not resolve for real.
      if (host === "fixturelabs.example") {
        return new Response(
          `<html><body><a href="mailto:rohan.sharma@personal.example">mail</a><a href="/about">about</a>Fixture Labs</body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }

      // The sweep chases a custom (non-freemail) email domain — designed.
      if (host === "personal.example") return new Response("not found", { status: 404 });

      // Anything else is a test bug: this run must not reach the internet.
      unregisteredHosts.add(host);
      return new Response("unregistered host", { status: 404 });
    } finally {
      netInFlight--;
    }
  }) as typeof fetch;
}

/* ── Seeded Reddit corpus ────────────────────────────────────────────────── */

const USERNAME = "fixtureveil";
let dataDir = "";

function post(id: string, subreddit: string, title: string, selftext: string, created: number) {
  return {
    id,
    name: `t3_${id}`,
    subreddit,
    author: USERNAME,
    title,
    selftext,
    created_utc: created,
    score: 5,
    permalink: `/r/${subreddit}/comments/${id}/x/`,
    url: `https://www.reddit.com/r/${subreddit}/comments/${id}/x/`,
    is_deleted: false,
    is_removed: false,
    source: "arctic-shift",
  };
}

function comment(id: string, subreddit: string, body: string, created: number, linkId = "aaa111") {
  return {
    id,
    name: `t1_${id}`,
    subreddit,
    author: USERNAME,
    body,
    created_utc: created,
    score: 3,
    permalink: `/r/${subreddit}/comments/${linkId}/x/${id}/`,
    link_id: `t3_${linkId}`,
    is_deleted: false,
    is_removed: false,
    source: "arctic-shift",
  };
}

/** Timestamps are pinned so the timezone fit and age arithmetic are
 *  deterministic: every item lands between 04:00 and 10:00 UTC, which leaves
 *  the 01:00-07:00 local sleep window empty at +05:30 and is therefore the
 *  offset the deterministic fit should prefer. */
const DAY = 86_400;
const MIDNIGHT = 1_600_048_800; // 2020-09-14T00:00:00Z
const at = (dayOffset: number, hourUtc: number) => MIDNIGHT + dayOffset * DAY + hourUtc * 3600;

function seedCorpus(dir: string): void {
  const posts = [
    post("aaa111", "fixture", "Working at Fixture Labs", "I moved to Hyderabad last year for work. reach me at rohan.sharma@personal.example", at(0, 4)),
    post("bbb222", "developersIndia", "Backend engineer, 3 years", "Mostly Go and TypeScript these days.", at(400, 6)),
  ];
  const comments = [
    comment("ccc333", "developersIndia", "I graduated in 2019 and joined Fixture Labs right after.", at(200, 5)),
    comment("ddd444", "hyderabad", "Hyderabad traffic is unreal.", at(250, 7)),
    comment("eee555", "fixture", "yeah same", at(260, 9)),
    comment("fff666", "developersIndia", "Go generics finally clicked for me last week.", at(300, 5)),
    comment("ggg777", "hyderabad", "Any good cafes near Madhapur to work from?", at(320, 8)),
    comment("hhh888", "fixture", "our on-call rotation is brutal this quarter", at(340, 6)),
    comment("iii999", "developersIndia", "postgres indexes are underrated", at(350, 4)),
    comment("jjj000", "golang", "channels vs mutexes, again", at(360, 10)),
    comment("kkk111", "hyderabad", "monsoon this year was mild", at(370, 7)),
    comment("lll222", "fixture", "shipping on fridays is a lifestyle", at(380, 9)),
  ];
  writeFileSync(join(dir, `u_${USERNAME}_posts_01.jsonl`), posts.map((p) => JSON.stringify(p)).join("\n") + "\n");
  writeFileSync(join(dir, `u_${USERNAME}_comments_01.jsonl`), comments.map((c) => JSON.stringify(c)).join("\n") + "\n");
}

/* ── Suite ───────────────────────────────────────────────────────────────── */

interface AuditOutcome {
  content: string;
  json?: any;
  brief?: string;
  statusLines: string[];
  logLines: string[];
  durationMs: number;
}

let outcome: AuditOutcome;

beforeAll(async () => {
  // Global state (env + fetch) is installed HERE, not at module scope, and
  // restored in afterAll: a module-scope stub survives a failed import and
  // leaks the fake network into whatever runs next in the process.
  snapshotEnv();
  installFetchStub();
  dataDir = mkdtempSync(join(tmpdir(), "osint-mock-"));
  seedCorpus(dataDir);

  firecrawlServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.json().catch(() => ({}));
      fcRequests.push({ path: url.pathname, body, at: Date.now() });
      fcInFlight++;
      fcPeakInFlight = Math.max(fcPeakInFlight, fcInFlight);
      try {
        await new Promise((r) => setTimeout(r, FC_LATENCY_MS));
        if (url.pathname.endsWith("/search")) {
          // Honor the shipped response shapes (hosted v2: data is the array).
          return json({ data: SEARCH_RESULTS });
        }
        if (url.pathname.endsWith("/scrape")) {
          const page = scrapeBodyFor(String(body.url ?? ""));
          return json({
            data: {
              metadata: { title: body.url, description: "" },
              markdown: page.markdown,
              links: page.links,
            },
          });
        }
        return json({ error: "unknown path" }, 404);
      } finally {
        fcInFlight--;
      }
    },
  });
  firecrawlBase = `http://127.0.0.1:${firecrawlServer.port}/v2`;

  // Self-hosted-style config: no API key required, and the client accepts the
  // URL as-is (so the fake server is the endpoint).
  process.env.FIRECRAWL_API_URL = firecrawlBase;
  delete process.env.FIRECRAWL_API_KEY;
  process.env.GITHUB_TOKEN = "";
  process.env.OSINT_IO_CONCURRENCY = "4";

  // Imported only after the LLM modules are mocked and the env is in place.
  const { runAudit } = await import("./pipeline.ts");
  const { loadEnvFile } = await import("../runtime/config.ts");
  void loadEnvFile; // .env.local must NOT re-point the endpoints under test

  const statusLines: string[] = [];
  const logLines: string[] = [];
  const started = Date.now();
  const result = await runAudit(
    { username: USERNAME, years: 7, web: true, dataDir },
    {
      onStatus: (m) => statusLines.push(m),
      onProgress: (m) => logLines.push(m),
    },
  );
  outcome = { ...result, statusLines, logLines, durationMs: Date.now() - started };
}, 120_000);

afterAll(() => {
  firecrawlServer?.stop(true);
  globalThis.fetch = realFetch;
  restoreEnv();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  // Restores spy mocks only — it does NOT unregister mock.module() replacements
  // (verified: the re-imported module still returns the canned factory). Real
  // isolation comes from `bun test --isolate`; see the file header.
  mock.restore();
});

/** A fake `twitter` CLI that speaks the real envelope contract. Written as a
 *  shell script so the production wrapper runs end to end: the read-only
 *  allowlist, envelope parsing, and profile normalization are all real. */
function writeFakeTwitterCli(dir: string): string {
  const path = join(dir, "fake-twitter.sh");
  writeFileSync(path, `#!/bin/sh
cmd="$1"; handle="$2"
case "$cmd" in
  status) printf '{"ok":true,"data":{"user":{"screenName":"burner_fixture"}}}' ;;
  user) printf '{"ok":true,"data":{"id":"1","name":"Rohan Sharma","screenName":"%s","bio":"backend engineer. rohan.sharma@personal.example","location":"Hyderabad","url":"https://fixturelabs.example","followers":120,"following":40,"tweets":900,"likes":10,"verified":false,"createdAtISO":"2019-03-01T00:00:00Z"}}' "$handle" ;;
  following) printf '{"ok":true,"data":[{"id":"2","name":"Rohan S","screenName":"fixtur3new","bio":"me elsewhere","location":"Hyderabad","url":"","followers":50,"following":30,"tweets":100,"likes":5,"verified":false,"createdAtISO":"2020-01-01T00:00:00Z"},{"id":"3","name":"random","screenName":"totally_unrelated_user","bio":"","location":"","url":"","followers":9,"following":9,"tweets":9,"likes":9,"verified":false,"createdAtISO":"2021-01-01T00:00:00Z"}]}' ;;
  user-posts) printf '{"ok":true,"data":[{"text":"shipping late again. github.com/fixturenew"},{"text":"hyderabad weather"}]}' ;;
  *) printf '{"ok":false,"error":"unsupported"}' ;;
esac
`, { mode: 0o755 });
  return path;
}

describe("mock end-to-end runAudit", () => {
  test("completes and renders every deterministic block", () => {
    expect(outcome.content.length).toBeGreaterThan(2_000);
    // Each deterministic pass renders its own section, independent of the
    // (mocked) narrative. The archive block is genuinely absent here: the CDX
    // stub returns no snapshot for the queried profile patterns, and the block
    // is omitted when empty rather than rendered as "0 results".
    const sections = outcome.content.split("\n").filter((l) => /^## /.test(l));
    expect(sections).toContain("## Username Existence Probes");
    expect(sections).toContain("## Posting-Time Timezone Estimate");
    expect(sections).toContain("## Direct Identifiers Extracted");
    expect(sections).toContain("## Model-Mentioned Identifiers (Unverified)");
    expect(sections).toContain("## Cross-Signal Corroboration");
    expect(sections).toContain("## Identity Graph");
    expect(outcome.content).not.toContain("## Web Archive Pass");
  });

  test("model-mentioned identifiers stay quarantined from the corpus set", () => {
    const ids = outcome.json.identifierCollections;
    // The ONLY email in the corpus came from a post selftext; the only handle
    // came from the mocked narrative. They must never land in the same bucket.
    expect(ids.corpus.emails).toEqual(["rohan.sharma@personal.example"]);
    expect(ids.corpus.socialHandles).toEqual([]);
    expect(ids.modelMentioned.socialHandles.length).toBeGreaterThan(0);
    expect(ids.modelMentioned.socialHandles.some((h: any) => ids.corpus.socialHandles.includes(h))).toBe(false);
  });

  test("the corpus identifier pass sees post SELF-TEXT, not just comment bodies", () => {
    // Regression: buildCorpusManifest read only `.body`, so a post's selftext
    // was invisible — identifiers disclosed in a post never reached the corpus
    // collection and post quotes could never validate as evidence. Caught by
    // this run: the email below lives only in a post, and the structured
    // findings pass dropped both quotes as "unsupported" before the fix.
    expect(outcome.json.identifierCollections.corpus.emails).toContain("rohan.sharma@personal.example");
    expect(outcome.json.structured.evidenceValidation.unsupported).toBe(0);
    const log = outcome.logLines.join("\n");
    expect(log).toMatch(/\[extract\] Corpus: 1 email\(s\)/);
  });

  test("the report reflects the deterministic verdict, not just the narrative", () => {
    expect(outcome.json.corroboration.overallRisk).toBe("high");
    expect(outcome.json.verdict.exposureSeverity).toBe("high");
    expect(outcome.json.verdict.attributionConfidence).toBe("high");
    expect(outcome.content).toMatch(/\*\*Verdict\*\* — exposure severity: \*\*high\*\*/);
  });

  test("every deterministic pass reported a result (nothing silently skipped)", () => {
    const log = outcome.logLines.join("\n");
    expect(log).toMatch(/\[web-sweep\]/);
    expect(log).toMatch(/\[github-pass\]/);
    expect(log).toMatch(/\[existence-probe\] Probing/);
    expect(log).toMatch(/\[archive-pass\] Querying/);
    expect(log).toMatch(/\[timezone\]/);
    // Corroboration is the LAST phase and reports through the log channel; the
    // point of asserting here is that it ran and produced a verdict.
    expect(log).toMatch(/\[corroboration\] \d+ cluster\(s\), risk=\w+/);
    expect(log).toMatch(/Verdict: exposure=\w+, attribution=\w+/);
  });

  test("the GitHub identity pass actually found the real-name leak", () => {
    const log = outcome.logLines.join("\n");
    expect(log).toMatch(/\[github-pass\] fixture(new|veil): ✔ profile found/);
    expect(log).toMatch(/name=Rohan Sharma/);
  });

  test("the bridge from the stale cross-reference reached the graph", () => {
    // github.com/fixturenew mentions the audited handle → bridge owner.
    const json = JSON.stringify(outcome.json ?? {});
    expect(json).toContain("fixturenew");
  });

  test("sweep searches ask for search-only results (no discarded page renders)", () => {
    const searches = fcRequests.filter((r) => r.path.endsWith("/search"));
    expect(searches.length).toBeGreaterThan(0);
    for (const search of searches) {
      // The regression this guards: scrapeOptions made every query render and
      // scrape five pages whose markdown the sweep then threw away.
      expect(search.body.scrapeOptions).toBeUndefined();
    }
  });

  test("scrapes stay inside the budget and carry the profile-extraction options", () => {
    const scrapes = fcRequests.filter((r) => r.path.endsWith("/scrape"));
    expect(scrapes.length).toBeGreaterThan(0);
    expect(scrapes.length).toBeLessThanOrEqual(25);
    // Profile pages must be scraped with onlyMainContent:false so bios and
    // sidebar links survive (that is where the bridge evidence is).
    expect(scrapes.some((s) => s.body.onlyMainContent === false)).toBe(true);
  });

  test("the network passes actually ran concurrently", () => {
    // Concurrency is the whole point of the pool: prove more than one request
    // was in flight at once, on both the Firecrawl and the raw-fetch paths.
    expect(fcPeakInFlight).toBeGreaterThan(1);
    expect(netPeakInFlight).toBeGreaterThan(1);
  });

  test("nothing escaped to an unregistered host", () => {
    expect([...unregisteredHosts]).toEqual([]);
  });

  test("the personal-site follow path runs through the injected resolver", () => {
    // The follower's destination policy resolves before connecting (fail
    // closed), so this route is only reachable via the stubbed resolver above.
    // Asserting the hit keeps that path exercised instead of silently skipped.
    expect(fetchHits.some((h) => h.host === "fixturelabs.example")).toBe(true);
  });

  test("the provider call budget is the calibrated one (no chunk amplification)", () => {
    // 3 domain sub-agents, one prompt each (the chunk-budget regression would
    // add chunks + consolidation calls here), 1 synthesis agent loop, 1
    // structured-findings pass. No live-agent fallback: the corpus was cached.
    const subAgents = llmCalls.filter((c) => c.kind === "promptOnce" && c.role === "subagent");
    expect(subAgents.length).toBe(3);
    const syntheses = llmCalls.filter((c) => c.kind === "agentLoop");
    expect(syntheses.length).toBe(1);
    const findings = llmCalls.filter((c) => c.kind === "promptOnce" && c.role === "synthesis");
    expect(findings.length).toBe(1);
    expect(llmCalls.length).toBe(5);
  });

  test("no prompt is anywhere near the chunk character budget", () => {
    const maxChars = Math.max(...llmCalls.map((c) => c.systemChars + c.userChars));
    // Well under MAX_PROMPT_CHARS: a prompt that grew to 180k would mean the
    // per-domain cap is not doing its job.
    expect(maxChars).toBeLessThan(180_000);
  });

  test("a full mocked audit finishes in seconds, not minutes", () => {
    // With ~30 faked round-trips at 8-12ms this is a smoke check that the
    // orchestration has no accidental sleeps left on the critical path.
    expect(outcome.durationMs).toBeLessThan(15_000);
  });
});

test("deep analysis consolidates seven chunks in the same two-round batches", async () => {
  const { runDeepAnalysis, MAX_ITEMS_PER_AGENT_CHUNK } = await import("./deep-analysis.ts");
  const count = 6 * MAX_ITEMS_PER_AGENT_CHUNK + 1;
  // Deleted authors with available bodies are pinned into all three domains.
  const comments = Array.from({ length: count }, (_, i) => ({
    id: `chunkfixture${i}`, author: "[deleted]", subreddit: "fixture",
    created_utc: 1_700_000_000 + i, body: "Text remains after the author was deleted.",
  }));
  const previousCap = process.env.DEEP_MAX_ITEMS_PER_DOMAIN;
  process.env.DEEP_MAX_ITEMS_PER_DOMAIN = String(count);
  const progress: string[] = [];
  const start = llmCalls.length;
  try {
    const result = await runDeepAnalysis(USERNAME, [], comments, undefined, (message) => progress.push(message));
    expect(result.subAgentResults.map((r) => [r.itemCount, r.chunkCount])).toEqual(Array(3).fill([count, 7]));
    for (const { label } of result.subAgentResults) {
      expect(progress.filter((line) => line.includes(`${label}: Consolidating`)).map((line) => line.split("round ")[1])).toEqual([
        "1, batch 1/2...", "1, batch 2/2...", "2, batch 1/1...",
      ]);
    }
    // Seven chunk calls and three consolidation calls per domain.
    expect(llmCalls.slice(start).filter((call) => call.role === "subagent")).toHaveLength(30);
  } finally {
    if (previousCap === undefined) delete process.env.DEEP_MAX_ITEMS_PER_DOMAIN;
    else process.env.DEEP_MAX_ITEMS_PER_DOMAIN = previousCap;
  }
});

/* ── Second scenario: the Twitter toggle + the live-agent fallback ──────────
 *
 * These are the two branches of runAudit that had never executed in a test:
 * the Twitter pass is driven through a fake `twitter` CLI binary (so the real
 * read-only wrapper runs), and the live-agent fallback is reached by asking for
 * a username with no cached corpus.
 */

describe("mock end-to-end: twitter toggle and live-agent fallback", () => {
  let twitterOutcome: AuditOutcome;
  let liveOutcome: AuditOutcome;
  let livePromptOnceCalls = 0;
  let liveAgentLoopCalls = 0;

  beforeAll(async () => {
    // Shares the temp dir + fake Firecrawl from the first suite's setup.
    process.env.TWITTER_CLI_BIN = writeFakeTwitterCli(dataDir);
    const { runAudit } = await import("./pipeline.ts");

    const twStatus: string[] = [];
    const twLog: string[] = [];
    const twResult = await runAudit(
      { username: USERNAME, years: 7, web: true, twitter: true, dataDir },
      { onStatus: (m) => twStatus.push(m), onProgress: (m) => twLog.push(m) },
    );
    twitterOutcome = { ...twResult, statusLines: twStatus, logLines: twLog, durationMs: 0 };

    const liveStatus: string[] = [];
    const liveLog: string[] = [];
    const beforeLive = llmCalls.length;
    const liveResult = await runAudit(
      // No cached corpus for this handle and an empty archive → the live
      // tool-driven agent path (the standard, non-deep mode).
      { username: "nocache_fixture", years: 1, web: false, dataDir },
      { onStatus: (m) => liveStatus.push(m), onProgress: (m) => liveLog.push(m) },
    );
    liveOutcome = { ...liveResult, statusLines: liveStatus, logLines: liveLog, durationMs: 0 };
    const liveCalls = llmCalls.slice(beforeLive);
    livePromptOnceCalls = liveCalls.filter((c) => c.kind === "promptOnce").length;
    liveAgentLoopCalls = liveCalls.filter((c) => c.kind === "agentLoop").length;
  }, 120_000);

  test("the twitter pass runs when the toggle is on", () => {
    const log = twitterOutcome.logLines.join("\n");
    expect(log).toMatch(/\[twitter-pass\] Operator \(burner\) account @burner_fixture is excluded/);
    expect(log).toMatch(/\[twitter-pass\] @fixtureveil: name="Rohan Sharma"/);
    // The follow-graph triage must surface the drift-variant alt account and
    // drop the unrelated one.
    expect(log).toMatch(/1 alt-account candidate\(s\): \[@fixtur3new\]/);
    expect(log).not.toMatch(/@totally_unrelated_user\]/);
  });

  test("the alt-lead closure re-probes the alt account through the other passes", () => {
    const log = twitterOutcome.logLines.join("\n");
    expect(log).toMatch(/\[loop\] Alt-lead handles from Twitter follow-graph: \[fixtur3new\]/);
    // The uncovered-before branch: the alt lead goes back through the GitHub
    // pass (the identity graph's next hop) and through a single-round re-sweep.
    expect(log).toMatch(/\[github-pass\] Probing 1 handle\(s\)/);
    expect(log).toMatch(/Round 1: 13 platform-targeted searches for "fixtur3new"/);
    // Twitter handles reached the corroboration inputs as their own domain.
    expect(twitterOutcome.json.identifierCollections.twitter.socialHandles.length).toBeGreaterThan(0);
  });

  test("a burner/operator account is never reported as a subject identity", () => {
    const handles = JSON.stringify(twitterOutcome.json.identifierCollections.twitter);
    expect(handles).toContain("fixtur3new");
    expect(handles).not.toContain("burner_fixture");
  });

  test("the live-agent fallback runs once when no corpus is available", () => {
    // No corpus → no multi-agent deep analysis, one tool-driven agent loop.
    expect(liveOutcome.content.length).toBeGreaterThan(0);
    expect(liveOutcome.content).not.toMatch(/Multi-Agent Deep Analysis/);
    expect(liveAgentLoopCalls).toBe(1);
    // The live path must not burn sub-agent calls it cannot use: the only
    // promptOnce here is the structured-findings pass that re-projects the
    // live report (no domain sub-agents, no consolidation).
    expect(livePromptOnceCalls).toBe(1);
    // ...and it still produces the deterministic post-processing blocks.
    expect(liveOutcome.json?.identifierCollections).toBeDefined();
  });
});
