/**
 * OpenAI-compatible backend. Wraps the official SDK. Used for OpenAI, Fireworks,
 * Gemini (OpenAI surface), Ollama, Groq, Together, etc. — anything speaking
 * Chat Completions.
 *
 * Owns native function-calling for the agent loop (including the
 * parallel_tool_calls fallback for providers that reject it).
 */

import type OpenAI from "openai";
import { activeRunControl, sleepUnlessAborted, throwIfScanAborted } from "../run-control.ts";
import type {
  AgentStepParams,
  AgentStepResult,
  CompleteParams,
  LLMClient,
  LLMMessage,
  ToolCall,
} from "./types.ts";
import type { ToolDefinition } from "../types.ts";

/** Extract plain text from an OpenAI chat-completion content field. */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return "";
}

function toOpenAITools(tools: ToolDefinition[]): any[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function toOpenAIMessages(messages: LLMMessage[]): any[] {
  return messages.map((m) => {
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        })),
      };
    }
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}

/** HTTP status carried by an SDK error (0 when the failure never got a
 *  response — connection reset, DNS, timeout). */
function errorStatus(err: any): number {
  const raw = err?.status ?? err?.response?.status;
  const status = Number(raw);
  return Number.isFinite(status) ? status : 0;
}

/**
 * Failures worth retrying at this (metered) layer: rate limits, server errors,
 * and transport failures. A 4xx other than 429 is deterministic — the request
 * shape is wrong — so retrying it only burns budget. The provider-shape
 * rejections we know how to fix are handled by the field-drop path first.
 */
function isRetryable(err: any): boolean {
  const status = errorStatus(err);
  if (status === 0) return true; // no response at all
  if (status === 429) return true;
  if (status >= 500) return true;
  return false;
}

/** `Retry-After` in ms, when the provider sent one (seconds, may be fractional). */
function retryAfterMs(err: any): number | undefined {
  const headers = err?.headers;
  const raw =
    typeof headers?.get === "function" ? headers.get("retry-after") : headers?.["retry-after"];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export class OpenAILLMClient implements LLMClient {
  readonly label = "openai";
  readonly model: string;
  private readonly client: OpenAI;

  /**
   * Total attempts (1 + retries) for a transient failure — 429, 5xx, transport.
   *
   * The SDK's OWN retry loop must stay disabled (`maxRetries: 0` where the
   * client is constructed): it fires real HTTP requests that the scan budget
   * never sees, so a one-call budget could produce several requests. Retries
   * live HERE instead, where every attempt goes through `callCompletion()` and
   * reserves a slot, and where the wait is abortable.
   */
  private static readonly MAX_ATTEMPTS = 3;

  constructor(client: OpenAI, model: string) {
    this.client = client;
    this.model = model;
  }

  private async createCompletion(request: any): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.callCompletion(request);
      } catch (err: any) {
        // An SDK AbortError from a scan-level abort must not be mistaken for a
        // provider-shape rejection and retried.
        throwIfScanAborted(err);
        const message = String(err?.message ?? "");
        // Some OpenAI-compatible providers reject optional OpenAI-only fields.
        // Retry without the offending field instead of aborting the whole run.
        // The retry goes through callCompletion (NOT the SDK directly) so it
        // reserves its own LLM slot: a retry is a real invocation, and charging
        // only the first attempt let a provider that rejects one field issue two
        // calls per charged slot.
        if ("parallel_tool_calls" in request && /parallel_tool_calls|unsupported|unknown|unrecognized|invalid/i.test(message)) {
          const { parallel_tool_calls: _parallel, ...withoutParallel } = request;
          return await this.callCompletion(withoutParallel);
        }
        if ("response_format" in request && /response_format|json_object|unsupported|unknown|unrecognized|invalid/i.test(message)) {
          const { response_format: _responseFormat, ...withoutResponseFormat } = request;
          return await this.callCompletion(withoutResponseFormat);
        }
        if (attempt >= OpenAILLMClient.MAX_ATTEMPTS || !isRetryable(err)) throw err;
        // Metered, abortable backoff. A cancelled scan must not sit out the wait.
        const wait =
          retryAfterMs(err) ??
          Math.round(500 * Math.pow(2, attempt - 1) * (0.8 + Math.random() * 0.4));
        await sleepUnlessAborted(wait);
      }
    }
  }

  /** One HTTP completion attempt: one LLM budget slot, carrying the scan
   *  signal so a cancel/deadline aborts the request in flight. */
  private async callCompletion(request: any): Promise<any> {
    const runControl = activeRunControl();
    runControl?.acquireLlm("openai completion");
    const options = runControl ? { signal: runControl.signal } : undefined;
    return await this.client.chat.completions.create(request, options);
  }

  async complete(params: CompleteParams): Promise<string> {
    const request: any = {
      model: params.model,
      temperature: params.temperature ?? 0.4,
      ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
      messages: [
        { role: "system", content: params.system },
        { role: "user", content: params.user },
      ],
    };
    if (params.json) request.response_format = { type: "json_object" };
    const response = await this.createCompletion(request);
    return extractText(response.choices[0]?.message?.content);
  }

  async agentStep(params: AgentStepParams): Promise<AgentStepResult> {
    const request: any = {
      model: params.model,
      temperature: params.temperature,
      messages: toOpenAIMessages(params.messages),
      tools: params.tools.length > 0 ? toOpenAITools(params.tools) : undefined,
      parallel_tool_calls: params.tools.length > 0 ? true : undefined,
      stream: false,
    };

    const response = await this.createCompletion(request);
    const msg = response.choices[0]?.message;
    const rawToolCalls = msg?.tool_calls ?? [];

    const toolCalls: ToolCall[] = rawToolCalls.map((call: any) => {
      const name = call.function?.name;
      let args: Record<string, any> = {};
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = { raw_arguments: call.function?.arguments ?? "" };
      }
      return { id: call.id ?? `${name}-${Math.random()}`, name, args };
    });

    const text = extractText(msg?.content);

    // Some providers return an empty assistant message with no tool calls.
    // Retry once without tools to coax out a final answer (matches old behavior).
    if (toolCalls.length === 0 && !text) {
      const fallback = await this.createCompletion({
        model: params.model,
        messages: toOpenAIMessages(params.messages),
        stream: false,
      });
      return { text: extractText(fallback.choices[0]?.message?.content), toolCalls: [] };
    }

    return { text, toolCalls };
  }
}
