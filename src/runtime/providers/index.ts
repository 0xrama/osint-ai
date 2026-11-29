/**
 * Provider resolution + factory + config validation.
 *
 * resolveProvider(): which backend to use.
 *   explicit --provider/LLM_PROVIDER flag wins, then auto-detect from env:
 *     - OPENAI_API_KEY / OPENAI_BASE_URL present ⇒ openai
 *     - otherwise ⇒ claude-code (so the tool still runs out-of-the-box when
 *       no API is configured). codex-cli is opt-in because there is no safe
 *       credential env to auto-detect; set LLM_PROVIDER=codex-cli or pass
 *       --provider codex-cli to use the local Codex subscription/login.
 *
 * assertLLMConfig(): validates the chosen backend's requirements. For openai
 * that means credentials + base URL; for CLI providers nothing is required
 * here (the binary is checked at spawn time).
 *
 * NOTE: this module imports only ./types, ./openai, CLI providers, and
 * ../config (runtimeConfig). It must NOT import config/models — that would
 * create an import cycle (models.ts imports resolveProvider from here).
 */

import OpenAI from "openai";
import { runtimeConfig } from "../config.ts";
import { isFirecrawlConfigured } from "../firecrawl.ts";
import { OpenAILLMClient } from "./openai.ts";
import { ClaudeCodeClient } from "./claude-code.ts";
import { CodexCliClient } from "./codex-cli.ts";
import { PiClient } from "./pi.ts";
import { AntigravityClient } from "./antigravity.ts";
import type { LLMClient, Provider } from "./types.ts";

export type { Provider, LLMClient, LLMMessage, ToolCall, CompleteParams, AgentStepParams, AgentStepResult } from "./types.ts";

function normalizeProvider(value: string): Provider {
  const p = value.trim().toLowerCase();
  if (
    p === "openai" ||
    p === "claude-code" ||
    p === "claudecode" ||
    p === "claude" ||
    p === "codex-cli" ||
    p === "codexcli" ||
    p === "codex" ||
    p === "pi" ||
    p === "antigravity" ||
    p === "antigrav" ||
    p === "agy"
  ) {
    if (p === "claudecode" || p === "claude") return "claude-code";
    if (p === "codexcli" || p === "codex") return "codex-cli";
    if (p === "antigrav" || p === "agy") return "antigravity";
    return p as Provider;
  }
  throw new Error(
    `Unknown LLM provider "${value}". Use "openai", "claude-code", "codex-cli", "pi", or "antigravity".`,
  );
}

/** A captured environment. The panel resolves a job's EFFECTIVE provider at
 *  enqueue time against a boot-time snapshot of this shape, because a running
 *  scan mutates process.env for its own run (see web/scan-worker.ts). */
export type EnvLike = Record<string, string | undefined>;

/**
 * Resolve the active provider. `overrides.provider` (from --provider or a
 * job's saved snapshot) wins, then LLM_PROVIDER, then auto-detect from
 * credentials.
 *
 * `overrides.env` reads a captured environment instead of the live
 * process.env. That is how the web panel asks "what would a scan with these
 * options actually run?" without racing the scan that is currently mutating
 * process.env for its own run.
 */
export function resolveProvider(overrides: { provider?: string; env?: EnvLike } = {}): Provider {
  const env = overrides.env ?? process.env;
  const explicit = overrides.provider ?? env.LLM_PROVIDER;
  if (explicit) return normalizeProvider(explicit);

  if (env.OPENAI_API_KEY || env.OPENAI_BASE_URL) return "openai";

  // No API credentials present → fall back to the Claude Code CLI session.
  return "claude-code";
}

/**
 * The env var that overrides the model for a provider. ONE definition, shared
 * by the per-run environment application (web/scan-worker.ts) and
 * resolveModel() — a second copy would drift (see gotcha 9 in AGENTS.md).
 */
export function modelEnvKey(provider: Provider): string {
  switch (provider) {
    case "openai":
      return "OPENAI_MODEL";
    case "claude-code":
      return "CLAUDE_CODE_MODEL";
    case "codex-cli":
      return "CODEX_CLI_MODEL";
    case "pi":
      return "PI_MODEL";
    case "antigravity":
      return "ANTIGRAVITY_MODEL";
  }
}

let cachedClient: LLMClient | null = null;
let cachedProvider: Provider | null = null;

/**
 * True when web research should go through the Firecrawl MCP server (claude-code
 * backend) instead of our own ReAct web tools. The Codex CLI backend keeps web
 * research in the app-owned ReAct tools for reproducibility.
 */
export function mcpWebPreferred(): boolean {
  if (resolveProvider() !== "claude-code") return false;
  return process.env.CLAUDE_CODE_WEB_VIA_MCP !== "0";
}

/**
 * Whether web research is available in the current run. For claude-code this is
 * the Firecrawl MCP server (no API key needed); for openai and codex-cli it's
 * our own Firecrawl client (self-hosted URL or cloud key).
 */
export function webToolsAvailable(web: boolean): boolean {
  if (!web) return false;
  if (resolveProvider() === "claude-code") return mcpWebPreferred();
  return isFirecrawlConfigured();
}

/**
 * System-prompt note telling a claude-code model to use the Firecrawl MCP tools
 * available natively in its environment. Empty on openai and codex-cli paths.
 */
export function mcpWebNote(): string {
  if (!mcpWebPreferred()) return "";
  return [
    "",
    "WEB RESEARCH (via MCP)",
    "Firecrawl web tools are available NATIVELY in your environment via MCP:",
    "  - firecrawl_search: search the web (returns titles, URLs, descriptions)",
    "  - firecrawl_scrape: read a specific URL as clean markdown",
    "  - firecrawl_crawl: follow a site and read its pages",
    "These execute automatically — no permission needed, no fences required. Use them aggressively and iteratively to hunt the subject's cross-platform identities (search the username in quotes, scrape promising profiles, cross-reference against Reddit markers).",
    "",
  ].join("\n");
}

/**
 * Get the active LLM client (memoized). Re-resolves if the provider changes
 * between calls (e.g. flags set process.env.LLM_PROVIDER after first call).
 */
export function getLLMClient(overrides: { provider?: string } = {}): LLMClient {
  const provider = resolveProvider(overrides);
  if (cachedClient && cachedProvider === provider) return cachedClient;

  if (provider === "openai") {
    const { apiKey, baseURL } = runtimeConfig.llm;
    // `maxRetries: 0` is load-bearing, not cosmetic: the SDK retries 429/5xx/
    // transport errors internally, and those retries are invisible to the scan
    // budget — a one-call budget could still hit the endpoint three times.
    // Every retry goes through OpenAILLMClient.createCompletion() instead,
    // where each attempt charges an LLM slot and the wait is abortable.
    const sdk = new OpenAI({ apiKey, baseURL, maxRetries: 0 });
    cachedClient = new OpenAILLMClient(sdk, process.env.OPENAI_MODEL?.trim() || "(role-based)");
  } else if (provider === "claude-code") {
    cachedClient = new ClaudeCodeClient("(claude-code default)");
  } else if (provider === "codex-cli") {
    cachedClient = new CodexCliClient("(codex-cli default)");
  } else if (provider === "pi") {
    cachedClient = new PiClient("(pi default)");
  } else {
    cachedClient = new AntigravityClient("(antigravity default)");
  }
  cachedProvider = provider;
  return cachedClient;
}

/**
 * Validate runtime config for the active provider. Throws a helpful message
 * explaining how to fix it when something is missing.
 */
export function assertLLMConfig(overrides: { provider?: string } = {}): void {
  const provider = resolveProvider(overrides);
  if (
    provider === "claude-code" ||
    provider === "codex-cli" ||
    provider === "pi" ||
    provider === "antigravity"
  ) {
    // No API credentials required; the CLI binary is checked at spawn time.
    return;
  }
  const missing: string[] = [];
  if (!runtimeConfig.llm.apiKey) missing.push("OPENAI_API_KEY");
  if (!runtimeConfig.llm.baseURL) missing.push("OPENAI_BASE_URL");
  if (missing.length > 0) {
    throw new Error(
      `Missing OpenAI-compatible runtime config: ${missing.join(", ")}. ` +
        `Edit .env.local / export the vars, OR switch to a CLI backend (pass --provider claude-code, --provider codex-cli, --provider pi, or --provider antigravity).`,
    );
  }
}
