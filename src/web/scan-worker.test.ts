/**
 * Scan worker: serialized runs, per-run environment isolation, cancellation
 * that releases the queue.
 *
 * Three production failure modes are pinned here:
 *
 *   1. `process.env` was mutated for a run and never restored, so a job with
 *      `provider: "auto"` or a blank model inherited the PREVIOUS job's
 *      `LLM_PROVIDER` / `*_MODEL` override.
 *   2. `/retry` replayed the REQUESTED options, so a retried `auto` job could
 *      resolve to a different backend than the job it was retrying. Enqueue
 *      now freezes the EFFECTIVE provider/model, and that resolution must never
 *      read an environment some other run is currently mutating.
 *   3. A cancelled run must release the worker, so the next queued job starts
 *      immediately instead of being wedged behind the cancelled one.
 *
 * The worker is injected with a plain env object (not process.env), so these
 * tests never disturb the real environment of other test files.
 */

import { describe, expect, test } from "bun:test";
import { RunControl, ScanAbortedError } from "../runtime/run-control.ts";
import {
	PROVIDER_ENV_KEYS,
	ScanWorker,
	applyRuntimeEnv,
	resolveEffectiveRuntime,
	snapshotProviderEnv,
	type EffectiveRuntimeOptions,
	type ProviderEnv,
} from "./scan-worker.ts";

/** Extra vars resolveProvider()/applyRuntimeEnv() read beyond the model keys. */
const AUX_ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "AGY_MODEL"] as const;

function env(pairs: Record<string, string | undefined>): ProviderEnv {
	const clean: ProviderEnv = {};
	for (const key of [...PROVIDER_ENV_KEYS, ...AUX_ENV_KEYS]) clean[key] = pairs[key];
	return clean;
}

describe("resolveEffectiveRuntime (enqueue-time effective settings)", () => {
	const baseEnv = env({
		LLM_PROVIDER: undefined,
		OPENAI_API_KEY: undefined,
		OPENAI_BASE_URL: undefined,
		CLAUDE_CODE_MODEL: "base-claude-model",
	});

	test("'auto' resolves against the base env, not the live process env", () => {
		const effective = resolveEffectiveRuntime({ provider: "auto", model: "" }, baseEnv);
		// No credentials in the snapshot → the claude-code fallback, with the
		// base env's model (NOT a leftover from another job).
		expect(effective).toEqual({ provider: "claude-code", model: "base-claude-model" });
	});

	test("a previous job's overrides cannot leak into an 'auto' + blank-model job", () => {
		const observed = env({ ...baseEnv });
		// Job 1 asks for openai + an explicit model: applied to the live env…
		const job1 = resolveEffectiveRuntime({ provider: "openai", model: "gpt-job-one" }, baseEnv);
		const restore = applyRuntimeEnv(job1, observed);
		expect(observed.LLM_PROVIDER).toBe("openai");
		expect(observed.OPENAI_MODEL).toBe("gpt-job-one");

		// …and job 2 (enqueued while job 1 runs) still resolves from the base
		// snapshot: 'auto' means the configured default, not job 1's override.
		const job2 = resolveEffectiveRuntime({ provider: "auto", model: "" }, baseEnv);
		expect(job2).toEqual({ provider: "claude-code", model: "base-claude-model" });

		restore();
	});

	test("an explicit provider/model request wins over the base env", () => {
		expect(resolveEffectiveRuntime({ provider: "pi", model: "  pi-model-x  " }, baseEnv)).toEqual({
			provider: "pi",
			model: "pi-model-x",
		});
	});

	test("credentials in the base snapshot still auto-detect openai", () => {
		const withKey = env({ OPENAI_API_KEY: "sk-fixture", OPENAI_MODEL: "gpt-base" });
		expect(resolveEffectiveRuntime({ provider: "auto", model: "" }, withKey)).toEqual({
			provider: "openai",
			model: "gpt-base",
		});
	});

	test("the REAL snapshot retains what auto-detection needs (base URL, no LLM_PROVIDER)", () => {
		// Regression: snapshotProviderEnv() used to drop OPENAI_API_KEY /
		// OPENAI_BASE_URL. The dashboard resolves "auto" against the snapshot, so
		// an OpenAI-configured host saved `claude-code` on every job while the
		// live env resolved `openai`. Snapshot and resolver must agree.
		const live = env({ OPENAI_BASE_URL: "https://api.example.test/v1", OPENAI_MODEL: "gpt-alt" });
		const snapshot = snapshotProviderEnv(live);
		expect(snapshot.OPENAI_BASE_URL).toBe("https://api.example.test/v1");
		expect(snapshot.OPENAI_API_KEY).toBeUndefined();
		expect(resolveEffectiveRuntime({ provider: "auto", model: "" }, snapshot)).toEqual({
			provider: "openai",
			model: "gpt-alt",
		});
	});

	test("an explicit LLM_PROVIDER in the snapshot still wins over credentials", () => {
		const live = env({ LLM_PROVIDER: "pi", OPENAI_API_KEY: "sk-fixture", PI_MODEL: "pi-model" });
		expect(resolveEffectiveRuntime({ provider: "auto", model: "" }, snapshotProviderEnv(live))).toEqual({
			provider: "pi",
			model: "pi-model",
		});
	});

	test("no base model resolves to '' (provider default), never a fabricated id", () => {
		const bare = env({ LLM_PROVIDER: "codex-cli" });
		expect(resolveEffectiveRuntime({ provider: "auto", model: "" }, bare)).toEqual({
			provider: "codex-cli",
			model: "",
		});
	});
});

describe("applyRuntimeEnv (per-run isolation)", () => {
	test("restores the environment exactly, including keys that were unset", () => {
		const target = env({ LLM_PROVIDER: "claude-code", CLAUDE_CODE_MODEL: undefined });
		const before = snapshotProviderEnv(target);
		const restore = applyRuntimeEnv({ provider: "openai", model: "gpt-run" }, target);
		expect(target.LLM_PROVIDER).toBe("openai");
		expect(target.OPENAI_MODEL).toBe("gpt-run");
		restore();
		expect(snapshotProviderEnv(target)).toEqual(before);
		expect("OPENAI_MODEL" in target).toBe(false); // key restored as unset
		expect(target.OPENAI_MODEL).toBeUndefined();
	});

	test("restoring never touches the auto-detection inputs", () => {
		// The detection keys are read-only inputs: a run must not delete or
		// rewrite the operator's credentials when it restores the environment.
		const target = env({ OPENAI_API_KEY: "sk-keep", OPENAI_BASE_URL: "https://api.example.test/v1" });
		const restore = applyRuntimeEnv({ provider: "claude-code", model: "sonnet" }, target);
		restore();
		expect(target.OPENAI_API_KEY).toBe("sk-keep");
		expect(target.OPENAI_BASE_URL).toBe("https://api.example.test/v1");
	});

	test("a blank model leaves the provider's model env untouched", () => {
		const target = env({ LLM_PROVIDER: "claude-code", CLAUDE_CODE_MODEL: "kept" });
		const restore = applyRuntimeEnv({ provider: "claude-code", model: "" }, target);
		expect(target.CLAUDE_CODE_MODEL).toBe("kept");
		restore();
		expect(target.CLAUDE_CODE_MODEL).toBe("kept");
	});
});

describe("ScanWorker (serialized runs)", () => {
	test("cancelling a run releases the worker for the next queued job", async () => {
		const worker = new ScanWorker(env({}));
		const order: string[] = [];
		const control = new RunControl();
		const jobA = worker.run({ provider: "claude-code", model: "" }, async () => {
			order.push("a:start");
			// Park like a real scan does (network/CLI work): unwind only on abort.
			await new Promise<void>((resolve) => control.signal.addEventListener("abort", () => resolve()));
			order.push("a:unwound");
			throw new ScanAbortedError("cancelled");
		});
		const jobB = worker.run({ provider: "openai", model: "gpt-b" }, async () => {
			order.push("b:start");
			return "b-done";
		});

		// A and B were enqueued back to back; only A is running.
		await Promise.resolve();
		expect(order).toEqual(["a:start"]);

		const settledA = jobA.catch((err) => err);
		control.abort("cancelled");

		// The cancelled job must not block the queue.
		expect(await jobB).toBe("b-done");
		expect(await settledA).toBeInstanceOf(ScanAbortedError);
		expect(order).toEqual(["a:start", "a:unwound", "b:start"]);
		control.dispose();
	});

	test("a throwing run also releases the worker (no wedged queue)", async () => {
		const worker = new ScanWorker(env({}));
		const failed = worker.run({ provider: "claude-code", model: "" }, async () => {
			throw new Error("provider exploded");
		});
		const after = worker.run({ provider: "claude-code", model: "" }, async () => "recovered");
		expect(await failed.catch((err) => (err as Error).message)).toBe("provider exploded");
		expect(await after).toBe("recovered");
	});

	test("runs are serialized: the second body starts only after the first ends", async () => {
		const worker = new ScanWorker(env({}));
		const order: string[] = [];
		const first = worker.run({ provider: "claude-code", model: "" }, async () => {
			order.push("1:start");
			await new Promise((r) => setTimeout(r, 10));
			order.push("1:end");
			return 1;
		});
		const second = worker.run({ provider: "openai", model: "gpt-2" }, async () => {
			order.push("2:start");
			return 2;
		});
		expect(await Promise.all([first, second])).toEqual([1, 2]);
		expect(order).toEqual(["1:start", "1:end", "2:start"]);
	});

	test("each run sees its OWN provider/model and the env is clean afterwards", async () => {
		const target = env({ LLM_PROVIDER: "claude-code", CLAUDE_CODE_MODEL: "base", OPENAI_MODEL: undefined });
		const worker = new ScanWorker(target);
		const seen: Array<{ llm: string | undefined; models: ProviderEnv }> = [];
		const capture = (options: EffectiveRuntimeOptions) =>
			worker.run(options, async () => {
				seen.push({ llm: target.LLM_PROVIDER, models: snapshotProviderEnv(target) });
				return options.provider;
			});

		await capture({ provider: "openai", model: "gpt-one" });
		await capture({ provider: "claude-code", model: "" });
		await worker.idle();

		expect(seen[0].llm).toBe("openai");
		expect(seen[0].models.OPENAI_MODEL).toBe("gpt-one");
		// The second run must NOT inherit OPENAI_MODEL from the first.
		expect(seen[1].llm).toBe("claude-code");
		expect(seen[1].models.OPENAI_MODEL).toBeUndefined();
		expect(seen[1].models.CLAUDE_CODE_MODEL).toBe("base");
		// …and nothing leaked past the queue.
		expect(target.LLM_PROVIDER).toBe("claude-code");
		expect(target.CLAUDE_CODE_MODEL).toBe("base");
		expect(target.OPENAI_MODEL).toBeUndefined();
	});
});
