/**
 * Offline abort-path exercise of `runAudit` — no LLM, no network.
 *
 * pipeline.mock.test.ts pins the happy path; this file pins the LIMIT path:
 * a scan whose LLM budget is exhausted mid-analysis must NOT fail the job —
 * it must return a partial report that says, per pass, exactly what was
 * checked, what stopped early, and what never ran. That distinction (not
 * "squeeze out another 20 seconds") is why run-control exists.
 *
 * Same boundaries as the mock test: the LLM layer is module-mocked, with the
 * mock honoring the scan budget exactly like a real provider would (one
 * acquireLlm per invocation, throwing ScanAbortedError when exhausted — see
 * runtime/providers/cli-runner.ts + openai.ts). The corpus is pre-seeded so
 * the download path is a cache hit and never touches the network.
 *
 * ISOLATION MANDATORY — same caveat as pipeline.mock.test.ts: mock.module()
 * is process-wide and not undone by mock.restore(). Run via `bun run test`.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeRunControl, RunControl, runWithControl } from "../runtime/run-control.ts";

const USERNAME = "fixturebudget";

let llmAcquires = 0;
let llmInvocations = 0;

mock.module("../runtime/llm.ts", () => ({
  promptOnce: async () => {
    // Behave like a real provider leaf: reserve one LLM slot before doing
    // any work, so the budget can stop the scan mid-pass.
    const control = activeRunControl();
    control?.acquireLlm("test sub-agent");
    llmAcquires++;
    llmInvocations++;
    return "## Identity\ncanned sub-agent narrative";
  },
}));

mock.module("../runtime/agent.ts", () => ({
  runAgentWithTools: async () => {
    const control = activeRunControl();
    control?.acquireLlm("test agent loop");
    llmAcquires++;
    llmInvocations++;
    return { text: "canned synthesis", iterations: 1, toolCalls: 0 };
  },
}));

function seedCorpus(dir: string): void {
  const at = (daysAgo: number) => Math.floor((Date.now() - daysAgo * 86_400_000) / 1000);
  const post = {
    id: "p1",
    title: "fixture budget post",
    selftext: "working on personal projects, reach me at budget@personal.example",
    author: USERNAME,
    subreddit: "fixture",
    created_utc: at(30),
    score: 5,
    num_comments: 1,
    url: "",
    permalink: "https://www.reddit.com/r/fixture/comments/p1/x/",
  };
  const comment = {
    id: "c1",
    body: "shipping on fridays is a lifestyle",
    author: USERNAME,
    subreddit: "fixture",
    created_utc: at(20),
    score: 3,
    permalink: "https://www.reddit.com/r/fixture/comments/p1/x/c1/",
    link_id: "t3_p1",
  };
  writeFileSync(join(dir, `u_${USERNAME}_posts_01.jsonl`), JSON.stringify(post) + "\n");
  writeFileSync(join(dir, `u_${USERNAME}_comments_01.jsonl`), JSON.stringify(comment) + "\n");
}

let dataDir: string;
let outcome: Awaited<ReturnType<typeof import("./pipeline.ts").runAudit>>;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "osint-abort-"));
  seedCorpus(dataDir);
  // Budget: two sub-agents may run, the third exhausts the scan's LLM budget.
  const control = new RunControl({ maxLlmCalls: 2, maxOutboundRequests: 50 });
  const { runAudit } = await import("./pipeline.ts");
  outcome = await runAudit(
    { username: USERNAME, years: 7, web: false, twitter: false, dataDir, control },
    {},
  );
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  mock.restore();
});

describe("runAudit with an exhausted LLM budget", () => {
  test("returns a partial result instead of throwing", () => {
    expect(outcome.aborted).toBeDefined();
    expect(outcome.aborted!.reason).toBe("llm-budget");
    expect(outcome.aborted!.message).toContain("LLM call budget exhausted");
    expect(outcome.json.aborted.reason).toBe("llm-budget");
    expect(outcome.json.scan.usage.llmCalls).toBe(2);
    expect(llmInvocations).toBeGreaterThanOrEqual(2); // at least two ran
    expect(outcome.json.scan.usage.llmCalls).toBe(2); // exactly two consumed budget
  });

  test("coverage distinguishes stopped-early from not-checked, per pass", () => {
    const byPass = new Map((outcome.coverage ?? []).map((e) => [e.pass, e]));
    // Deep analysis started and was cut short by the budget.
    expect(byPass.get("deep")?.status).toBe("budget-exhausted");
    // The passes after it never started.
    expect(byPass.get("live")?.status).toBe("not-checked");
    expect(byPass.get("findings")?.status).toBe("not-checked");
    // The corpus WAS checked (cache hit) — "completed", not "not checked".
    expect(byPass.get("download")?.status).toBe("completed");
    // Web-off passes are deliberate skips, phrased as "not checked — skipped".
    expect(byPass.get("sweep")?.status).toBe("skipped");
    expect(byPass.get("github")?.status).toBe("skipped");
    expect(byPass.get("probes")?.status).toBe("skipped");
    expect(byPass.get("archive")?.status).toBe("skipped");
    expect(byPass.get("twitter")?.status).toBe("skipped");
    // Timezone fit ran over the cached corpus.
    expect(byPass.get("timezone")?.status).toMatch(/completed|checked-empty/);
  });

  test("the report says it is partial and renders the coverage table", () => {
    expect(outcome.content).toContain("Partial Scan — Analysis Did Not Run");
    expect(outcome.content).toContain("## Scan Coverage");
    expect(outcome.content).toContain("stopped early — budget exhausted");
    expect(outcome.content).toContain("Deep analysis (sub-agents + findings + synthesis)");
    expect(outcome.content).toContain("not checked");
    // The banner explains the retry affordance.
    expect(outcome.content).toContain("Re-run the scan");
  });

  test("the deterministic blocks that did run are still in the report", () => {
    // Corpus identifiers survive (regex extraction is budget-independent).
    expect(outcome.directIdentifiers?.emails).toContain("budget@personal.example");
    expect(outcome.content).toContain("## Direct Identifiers Extracted");
  });
});
