/**
 * Unit tests for the report-grounded chat module (src/analysis/chat.ts).
 *
 * Covers system-prompt construction without provider round-trips.
 */

import { describe, expect, test } from "bun:test";
import { buildChatSystemPrompt, type ChatContext } from "./chat.ts";

const ctx: ChatContext = {
  username: "alice",
  report: "# Report for alice\n\nThe subject is based in Seattle.",
  structured: {
    overallRisk: "high",
    summary: "Resolves to a Seattle-based developer.",
    identity: {
      exactUser: "Alice Example",
      rationale: "GitHub + Reddit cross-match.",
      publicProofUrls: ["https://github.com/alice-example"],
    },
    findings: [
      {
        category: "location",
        claim: "Subject lives in Seattle.",
        confidence: "high",
        rationale: "Multiple posts mention Seattle landmarks.",
        evidence: [{ quote: "I commute over the I-90 bridge", permalink: "https://reddit.com/x" }],
        remediation: "Remove neighborhood references.",
      },
    ],
  },
  directIdentifiers: {
    emails: ["alice@example.com"],
    socialHandles: [{ platform: "github", handle: "alice-example", url: "https://github.com/alice-example" }],
  },
};

describe("buildChatSystemPrompt", () => {
  test("grounds the persona in the report and structured artifacts", () => {
    const prompt = buildChatSystemPrompt(ctx);
    expect(prompt).toContain("u/alice");
    expect(prompt).toContain("Seattle");
    expect(prompt).toContain("overallRisk: high");
    expect(prompt).toContain("alice@example.com");
    expect(prompt).toContain("github:alice-example");
  });

  test("handles a bare context without optional artifacts", () => {
    const prompt = buildChatSystemPrompt({ username: "bob", report: "nothing here" });
    expect(prompt).toContain("u/bob");
    expect(prompt).not.toContain("overallRisk");
  });
});
