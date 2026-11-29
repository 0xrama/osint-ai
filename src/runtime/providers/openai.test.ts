/**
 * OpenAI-compatible backend: retry/fallback paths must charge the LLM budget.
 *
 * `createCompletion` retries a rejected request without the offending optional
 * field (`parallel_tool_calls`, `response_format`) because some compatible
 * providers reject OpenAI-only parameters. That retry is a REAL second HTTP
 * completion, but it used to call the SDK directly, bypassing the scan budget —
 * so a provider that rejects one field issued two invocations per charged slot
 * and the LLM-call limit could be doubled silently.
 *
 * The fake client below is the whole provider surface used by the class
 * (`chat.completions.create`), so no network and no SDK behavior is involved.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { RunControl, ScanAbortedError, runWithControl } from "../run-control.ts";
import { getLLMClient } from "./index.ts";
import { OpenAILLMClient } from "./openai.ts";

const TOOLS = [
	{
		name: "web_search",
		description: "search",
		parameters: { type: "object", properties: { query: { type: "string" } } },
		execute: async () => "",
	},
];

interface FakeCall {
	request: any;
	signal?: AbortSignal;
}

/** Client whose first call is rejected for the given reason, then succeeds. */
function rejectingClient(rejection: string): { client: any; calls: FakeCall[] } {
	const calls: FakeCall[] = [];
	const client = {
		chat: {
			completions: {
				create: async (request: any, options?: { signal?: AbortSignal }) => {
					calls.push({ request, signal: options?.signal });
					if (calls.length === 1) throw new Error(rejection);
					return { choices: [{ message: { content: "final answer", tool_calls: [] } }] };
				},
			},
		},
	};
	return { client, calls };
}

const STEP = { model: "fixture-model", messages: [{ role: "user" as const, content: "hi" }], tools: TOOLS };

describe("OpenAILLMClient budget accounting", () => {
	test("the field-rejection retry reserves its own LLM slot", async () => {
		const { client, calls } = rejectingClient("400 unsupported parameter: parallel_tool_calls");
		const llm = new OpenAILLMClient(client, "fixture-model");
		const control = new RunControl({ maxLlmCalls: 100 });
		const result = await runWithControl(control, () => llm.agentStep(STEP));
		expect(result.text).toBe("final answer");
		expect(calls.length).toBe(2);
		// Two real HTTP completions ⇒ two charged calls (was 1).
		expect(control.usage().llmCalls).toBe(2);
		// The retry drops the offending field instead of resending it.
		expect("parallel_tool_calls" in calls[1].request).toBe(false);
		control.dispose();
	});

	test("a retry cannot outrun the LLM budget", async () => {
		const { client, calls } = rejectingClient("400 unsupported parameter: parallel_tool_calls");
		const llm = new OpenAILLMClient(client, "fixture-model");
		// Only one slot: the retry is the budget stop, not a free request.
		const control = new RunControl({ maxLlmCalls: 1 });
		let error: unknown;
		try {
			await runWithControl(control, () => llm.agentStep(STEP));
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("llm-budget");
		expect(calls.length).toBe(1);
		control.dispose();
	});

	test("the empty-message fallback also charges a slot", async () => {
		const responses = [
			{ choices: [{ message: { content: "", tool_calls: [] } }] },
			{ choices: [{ message: { content: "recovered answer" } }] },
		];
		const calls: FakeCall[] = [];
		const client = {
			chat: {
				completions: {
					create: async (request: any, options?: { signal?: AbortSignal }) => {
						calls.push({ request, signal: options?.signal });
						return responses.shift();
					},
				},
			},
		};
		const llm = new OpenAILLMClient(client as any, "fixture-model");
		const control = new RunControl({ maxLlmCalls: 100 });
		const result = await runWithControl(control, () => llm.agentStep(STEP));
		expect(result.text).toBe("recovered answer");
		expect(control.usage().llmCalls).toBe(2);
		control.dispose();
	});
});

describe("OpenAILLMClient transient retries (metered)", () => {
	/** Client that throws `failures` times, then answers. */
	function flakyClient(failures: Array<{ status?: number; message?: string; headers?: Record<string, string> }>) {
		const calls: FakeCall[] = [];
		const client = {
			chat: {
				completions: {
					create: async (request: any, options?: { signal?: AbortSignal }) => {
						calls.push({ request, signal: options?.signal });
						const next = failures.shift();
						if (next) {
							throw Object.assign(new Error(next.message ?? `HTTP ${next.status}`), {
								status: next.status,
								headers: new Headers(next.headers ?? {}),
							});
						}
						return { choices: [{ message: { content: "recovered", tool_calls: [] } }] };
					},
				},
			},
		};
		return { client, calls };
	}

	test("a 429 is retried through the metered wrapper — one charge per HTTP request", async () => {
		// The regression: the SDK's own retry loop (maxRetries: 2) fired a second
		// HTTP request that never reached acquireLlm, so a one-call budget
		// produced two requests for one charged call.
		const { client, calls } = flakyClient([{ status: 429, headers: { "retry-after": "0.01" } }]);
		const llm = new OpenAILLMClient(client as any, "fixture-model");
		const control = new RunControl({ maxLlmCalls: 100 });
		const result = await runWithControl(control, () => llm.agentStep(STEP));
		expect(result.text).toBe("recovered");
		expect(calls.length).toBe(2);
		expect(control.usage().llmCalls).toBe(2);
		control.dispose();
	});

	test("with a one-call budget the transient retry is refused, not silently free", async () => {
		const { client, calls } = flakyClient([
			{ status: 429, headers: { "retry-after": "0.01" } },
			{ status: 429 },
		]);
		const llm = new OpenAILLMClient(client as any, "fixture-model");
		const control = new RunControl({ maxLlmCalls: 1 });
		let error: unknown;
		try {
			await runWithControl(control, () => llm.agentStep(STEP));
		} catch (err) {
			error = err;
		}
		expect(error).toBeInstanceOf(ScanAbortedError);
		expect((error as ScanAbortedError).reason).toBe("llm-budget");
		// Exactly one HTTP request was issued for the one charged call.
		expect(calls.length).toBe(1);
		control.dispose();
	});

	test("a deterministic 4xx is not retried (no budget burn on a broken request)", async () => {
		const { client, calls } = flakyClient([{ status: 422, message: "unprocessable entity" }]);
		const llm = new OpenAILLMClient(client as any, "fixture-model");
		const control = new RunControl({ maxLlmCalls: 100 });
		let error: unknown;
		try {
			await runWithControl(control, () => llm.agentStep(STEP));
		} catch (err) {
			error = err;
		}
		expect((error as Error).message).toContain("unprocessable entity");
		expect(calls.length).toBe(1);
		expect(control.usage().llmCalls).toBe(1);
		control.dispose();
	});

	test("the SDK client is built with internal retries DISABLED", async () => {
		// Structural guarantee for the fix above: the SDK must never retry on its
		// own, because those requests bypass the scan budget entirely.
		const saved = {
			LLM_PROVIDER: process.env.LLM_PROVIDER,
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
		};
		try {
			process.env.LLM_PROVIDER = "openai";
			process.env.OPENAI_API_KEY = "sk-fixture-no-network";
			process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
			const llm = getLLMClient({ provider: "openai" });
			expect(llm).toBeInstanceOf(OpenAILLMClient);
			// Constructing the SDK performs no I/O; the option is what matters.
			expect((llm as any).client.maxRetries).toBe(0);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
