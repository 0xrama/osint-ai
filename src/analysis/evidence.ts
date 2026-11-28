/**
 * Evidence provenance model — the "research contract" types (Phase 0).
 *
 * Historically this codebase carried ONE overloaded concept — "risk" — that
 * conflated three distinct questions:
 *
 *   1. Observation        — what a source literally contains.
 *   2. Candidate linkage  — why that source *might* belong to the Reddit subject.
 *   3. Corroborated attribution — independently supported same-person linkage.
 *
 * Conflating them is what let a single GitHub observation be counted as two
 * independent domains (the corroboration double-count), let a hallucinated
 * model email become a "deterministic direct identifier", and let schema-valid
 * evidence pass as real evidence. This module re-establishes the contract.
 *
 * It holds:
 *   - `IdentifierCollections`   — identifiers kept strictly separated by the
 *                                 source domain that produced them, so no one
 *                                 observation is ever counted under two
 *                                 corroboration domains. Merging for DISPLAY
 *                                 happens only at render time.
 *   - `AuditVerdict`            — the de-overloaded verdict: two orthogonal
 *                                 axes (exposure severity, attribution
 *                                 confidence) + a typed contradiction list.
 *                                 The legacy `overallRisk` enum is retained as
 *                                 a compatibility projection of
 *                                 `exposureSeverity`.
 */

import type { DirectIdentifiers } from "./extract.ts";

/* ────────────────────────────────────────────────────────────────────────
 * Separated identifier collections
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Identifier observations, kept strictly separated by the source domain that
 * produced them. The load-bearing rule:
 *
 *     corroboration counts ONE observation exactly ONCE — under the single
 *     domain that actually produced it. Never merge these before corroboration.
 *
 * `corpus`     — regex over the RAW Reddit history (pre-filter, so identifiers
 *                in items the heuristic filter dropped are still found).
 *                Deterministic.
 * `web`        — regex over the deterministic web sweep's SCRAPED pages only
 *                (never search snippets). Deterministic.
 * `github`     — GitHub REST API profile fields + author-verified commit
 *                identities. Deterministic.
 * `twitter`    — twitter-cli profile reads + follow-graph alt-account
 *                candidates + website/bio/tweet identifiers. Deterministic.
 * `modelMentioned` — regex over the LLM report text. NOT deterministic: the
 *                model may paraphrase, repeat, or hallucinate. It is NEVER
 *                counted as an independent corroboration domain — it is surfaced
 *                separately so an invented email can never masquerade as a
 *                verified leak.
 */
export interface IdentifierCollections {
	corpus: DirectIdentifiers;
	web: DirectIdentifiers;
	github: DirectIdentifiers;
	twitter: DirectIdentifiers;
	modelMentioned: DirectIdentifiers;
}

/** Build an empty collection bag (useful for the no-corpus standard path). */
export function emptyIdentifierCollections(): IdentifierCollections {
	return {
		corpus: { emails: [], socialHandles: [] },
		web: { emails: [], socialHandles: [] },
		github: { emails: [], socialHandles: [] },
		twitter: { emails: [], socialHandles: [] },
		modelMentioned: { emails: [], socialHandles: [] },
	};
}

/**
 * Merge any number of identifier sets into one deduped set (emails by value,
 * handles by platform + lowercased handle).
 *
 * The ONE merge implementation: the display projection below and the offline
 * eval runner both call it. Used for DISPLAY and SCORING only — never as an
 * input to corroboration, which must keep counting each observation under the
 * single domain that produced it.
 */
export function mergeIdentifierSets(sets: DirectIdentifiers[]): DirectIdentifiers {
	const emails = new Set<string>();
	const handleKeys = new Set<string>();
	const handles: DirectIdentifiers["socialHandles"] = [];
	for (const di of sets) {
		for (const e of di.emails) emails.add(e);
		for (const h of di.socialHandles) {
			const k = `${h.platform}:${h.handle.toLowerCase()}`;
			if (handleKeys.has(k)) continue;
			handleKeys.add(k);
			handles.push(h);
		}
	}
	return { emails: [...emails], socialHandles: handles };
}

/**
 * Merge the four collections into a single deduped display set. Used ONLY for
 * report rendering / display projections — never as an input to corroboration.
 * `modelMentioned` is excluded by default so displayed "direct identifiers"
 * stay deterministic; pass `includeModel: true` to fold it in (clearly labeled
 * at the call site).
 */
export function mergeIdentifiersForDisplay(
	collections: IdentifierCollections,
	includeModel = false,
): DirectIdentifiers {
	const sets = [collections.corpus, collections.web, collections.github, collections.twitter];
	if (includeModel) sets.push(collections.modelMentioned);
	return mergeIdentifierSets(sets);
}

/* ────────────────────────────────────────────────────────────────────────
 * The de-overloaded verdict
 * ──────────────────────────────────────────────────────────────────────── */

/** Verdict axis level (lowercase, matching the corroboration layer's vocab). */
export type VerdictLevel = "low" | "medium" | "high";

/** A single contradiction between independently-sourced signals. */
export interface Contradiction {
	/** the signal dimension that conflicts (location / employer / real_name / …) */
	signalType: string;
	/** human-readable description, as rendered in the report */
	description: string;
}

/**
 * The de-overloaded audit verdict: two orthogonal axes + typed contradictions.
 *
 *   exposureSeverity      — how much the pseudonymous footprint leaks (the
 *                           legacy "overallRisk" ladder, retained as a
 *                           compatibility projection of this field).
 *   attributionConfidence — how strongly the evidence resolves to ONE real
 *                           person (independent multi-domain identity anchors,
 *                           penalized by identity contradictions).
 *
 * A third "evidence quality" axis and a 0–100 aggregate score used to live
 * here. Both were derived from the same cluster fields as the two axes above,
 * neither drove a decision, and the score's weights were uncalibratable
 * magic numbers — so the calibrated ladder is the only exposure signal now.
 * `overallRisk` on StructuredFindings / CorroborationResult is kept only as a
 * backwards-compatible projection of `exposureSeverity`.
 */
export interface AuditVerdict {
	exposureSeverity: VerdictLevel;
	attributionConfidence: VerdictLevel;
	contradictions: Contradiction[];
}

/**
 * Signal types that directly attribute a real person. Single definition —
 * the risk ladder and the verdict both consult it, so the two can never
 * disagree about what counts as an identity anchor.
 */
export const STRONG_IDENTITY_SIGNALS = ["real_name", "email", "handle"] as const;

export function isStrongIdentitySignal(signalType: string): boolean {
	return (STRONG_IDENTITY_SIGNALS as readonly string[]).includes(signalType);
}

/** An all-low verdict with no contradictions (the safe default / empty state). */
export function emptyVerdict(): AuditVerdict {
	return { exposureSeverity: "low", attributionConfidence: "low", contradictions: [] };
}

/* ────────────────────────────────────────────────────────────────────────
 * Verdict derivation (pure; called by the corroboration layer)
 * ──────────────────────────────────────────────────────────────────────── */

/** Minimal structural view of a corroboration cluster + validation stats —
 *  enough to derive the verdict without importing the full CorroborationResult
 *  type (keeps this module a leaf with no import cycle). */
export interface VerdictInput {
	/** the calibrated risk ladder (becomes exposureSeverity). */
	overallRisk: VerdictLevel;
	clusters: Array<{
		signalType: string;
		independentSources: number;
		domainCount: number;
		corroborating: boolean;
		contradictions?: string[];
	}>;
	/** Typed contradictions as detected — never re-parsed from their prose. */
	contradictions: Contradiction[];
}

/**
 * Derive the de-overloaded AuditVerdict from a corroboration result. Pure
 * function of its inputs.
 *
 *   exposureSeverity      ← the calibrated risk ladder (overallRisk).
 *   attributionConfidence ← presence of corroborated, cross-domain STRONG
 *                           identity anchors (name/email/handle), capped by
 *                           identity contradictions.
 */
export function buildVerdict(input: VerdictInput): AuditVerdict {
	const clusters = input.clusters ?? [];
	const contradictions = input.contradictions ?? [];
	const strongCorroborated = clusters.filter(
		(c) => isStrongIdentitySignal(c.signalType) && c.corroborating && c.independentSources >= 2,
	);
	const strongAny = clusters.filter(
		(c) => isStrongIdentitySignal(c.signalType) && c.independentSources >= 1,
	);
	const corroborated = clusters.filter((c) => c.corroborating);

	// Identity contradictions cap attribution confidence.
	const identityContradictions = contradictions.filter((c) =>
		c.signalType === "real_name" || c.signalType === "location" || c.signalType === "general",
	);

	let attribution: VerdictLevel;
	if (strongCorroborated.length >= 1 && identityContradictions.length === 0) {
		attribution = "high";
	} else if (strongAny.length >= 1 || (corroborated.length >= 2 && identityContradictions.length === 0)) {
		attribution = "medium";
	} else {
		attribution = "low";
	}
	if (identityContradictions.length > 0 && attribution === "high") attribution = "medium";

	return {
		exposureSeverity: input.overallRisk,
		attributionConfidence: attribution,
		contradictions,
	};
}
