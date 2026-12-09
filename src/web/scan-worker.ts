/**
 * Serialized scan worker + per-run provider/model isolation.
 *
 * Scans select their LLM backend/model by MUTATING process.env (the provider
 * layer is env-driven by design — `LLM_PROVIDER`, `CLAUDE_CODE_MODEL`,
 * `OPENAI_MODEL`, …), and `getLLMClient()` caches ONE global client. Two
 * concurrent scans on different backends would read each other's environment
 * mid-run, so runs stay strictly serialized — that part is deliberate.
 *
 * Serialization alone was not enough, because the mutation was never undone:
 *
 *   1. A job with `provider: "auto"` inherits the PREVIOUS job's
 *      `LLM_PROVIDER` (it sits in process.env after that job finished).
 *   2. A job with a blank model inherits the previous job's `*_MODEL`
 *      override, so "provider default" silently became "whatever the last
 *      scan asked for".
 *   3. `/retry` replayed the REQUESTED options, not what actually ran, so a
 *      retried `auto` job could resolve to a different backend than the job it
 *      was retrying.
 *
 * This module fixes all three:
 *
 *   - `snapshotProviderEnv()` captures the boot-time provider/model env (plus
 *     the keys provider auto-detection reads, so "auto" can be replayed
 *     faithfully) once; `resolveEffectiveRuntime()` resolves a requested option
 *     set against that snapshot (never against the live, mid-run process.env)
 *     so enqueue time can save the EFFECTIVE provider + model. A retry replays
 *     exactly those.
 *   - `applyRuntimeEnv()` applies one run's effective settings and returns a
 *     restore function; `ScanWorker.run()` always calls it in a `finally`, so
 *     the environment is back to its pre-run state before the next job starts
 *     and nothing leaks between runs or into /api/chat.
 *
 * The worker is a thin generic seam (no job store, no HTTP, no pipeline) so the
 * queueing contract — including "a cancelled run must not wedge the queue" — is
 * testable without booting the dashboard.
 */

import { modelEnvKey, resolveProvider, type Provider } from "../runtime/providers/index.ts";

/** Provider/model env keys a scan run may WRITE (and must therefore restore). */
export const PROVIDER_ENV_KEYS = [
	"LLM_PROVIDER",
	"OPENAI_MODEL",
	"CLAUDE_CODE_MODEL",
	"CODEX_CLI_MODEL",
	"PI_MODEL",
	"ANTIGRAVITY_MODEL",
] as const;

/** Keys provider AUTO-DETECTION reads. A run never writes them — they are
 *  retained in the snapshot only so `resolveEffectiveRuntime({provider:"auto"})`
 *  can replay the boot-time decision exactly (drop them and an OpenAI base URL
 *  with no explicit `LLM_PROVIDER` resolves to openai from the live env but to
 *  claude-code from the snapshot — the dashboard would then save the wrong
 *  provider on the job). Values are held in memory only; nothing logs them. */
export const PROVIDER_DETECTION_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL"] as const;

/** Everything `snapshotProviderEnv()` retains. */
export const SNAPSHOT_ENV_KEYS = [...PROVIDER_ENV_KEYS, ...PROVIDER_DETECTION_KEYS] as const;

export type ProviderEnv = Record<string, string | undefined>;

export interface RequestedRuntimeOptions {
	/** "auto" = whatever the environment resolves to (the panel's default). */
	provider: "auto" | Provider;
	/** "" = the provider's own default model. */
	model: string;
}

export interface EffectiveRuntimeOptions {
	provider: Provider;
	model: string;
}

/** Copy the provider/model AND auto-detection keys out of an environment.
 *  Both halves are needed: the model/provider keys describe what a run may
 *  change, the detection keys decide what "auto" means. */
export function snapshotProviderEnv(
	env: ProviderEnv = process.env,
	keys: readonly string[] = SNAPSHOT_ENV_KEYS,
): ProviderEnv {
	const snapshot: ProviderEnv = {};
	for (const key of keys) snapshot[key] = env[key];
	return snapshot;
}

/**
 * Resolve the provider/model a run will ACTUALLY use, reading the given
 * environment snapshot (pass the boot-time one, never the live process.env
 * while some other run may be mutating it).
 *
 * Model resolution mirrors `resolveModel()`: an explicit request wins, else the
 * provider's env default, else "" (which means "the provider's own built-in
 * default" — deliberately NOT a fabricated model id like "(codex cli default)",
 * which would be passed to the CLI as a real model name).
 */
export function resolveEffectiveRuntime(
	requested: RequestedRuntimeOptions,
	baseEnv: ProviderEnv = process.env,
): EffectiveRuntimeOptions {
	const provider = resolveProvider({
		provider: requested.provider === "auto" ? undefined : requested.provider,
		env: baseEnv,
	});
	const requestedModel = requested.model.trim();
	const model = requestedModel || (baseEnv[modelEnvKey(provider)] ?? "").trim();
	return { provider, model };
}

/** Write one run's effective settings into `env`; the returned function puts
 *  the environment back exactly as it was (deleting keys that were absent). */
export function applyRuntimeEnv(
	options: EffectiveRuntimeOptions,
	env: ProviderEnv = process.env,
): () => void {
	// Snapshot only the keys this function may WRITE — the detection keys are
	// read-only inputs and are never restored (or deleted).
	const previous = snapshotProviderEnv(env, PROVIDER_ENV_KEYS);
	env.LLM_PROVIDER = options.provider;
	if (options.model) env[modelEnvKey(options.provider)] = options.model;
	return () => {
		for (const key of PROVIDER_ENV_KEYS) {
			const before = previous[key];
			if (before === undefined) delete env[key];
			else env[key] = before;
		}
	};
}

/**
 * Runs scan bodies one at a time, each under its own environment.
 *
 * A rejected/cancelled run never blocks the queue: the internal chain absorbs
 * the outcome (`then(run, run)`) and every run restores the environment in a
 * `finally`, so the next queued job starts from a clean slate as soon as the
 * previous one unwinds — cancellation included.
 */
export class ScanWorker {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly env: ProviderEnv = process.env) {}

	/** Enqueue `fn` under `options`; resolves/rejects with `fn`'s own outcome. */
	run<T>(options: EffectiveRuntimeOptions, fn: () => Promise<T>): Promise<T> {
		const execute = async (): Promise<T> => {
			const restore = applyRuntimeEnv(options, this.env);
			try {
				return await fn();
			} finally {
				restore();
			}
		};
		const next = this.chain.then(execute, execute);
		// The chain must survive a failed run, or one crash would wedge every
		// job behind it.
		this.chain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Resolves when the queue has drained (tests, graceful shutdown). */
	async idle(): Promise<void> {
		await this.chain.then(
			() => undefined,
			() => undefined,
		);
	}
}
