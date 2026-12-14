/**
 * Deterministic identifier extraction.
 *
 * The LLM agents sometimes paraphrase obvious leaks away ("the bio shows an
 * email" instead of citing the email), so we run a regex pass over the Reddit
 * corpus (and the report text) and surface the raw hits. This guarantees that
 * any concrete email or cross-platform handle present in the data ends up
 * visible in the report regardless of model behavior — these are the strongest,
 * non-negotiable cross-platform keys for identity resolution.
 *
 * Adapted from the defensive "deanonymizer" reference project's regex pass.
 *
 * Two forms beyond full URLs are extracted, because they are how people
 * actually write on bios, posts and link-in-bio pages:
 *   - scheme-less profile URLs ("GitHub: github.com/foo") — canonicalized to
 *     https:// when matched without a scheme;
 *   - labelled bare @-handles ("Twitter: @foo", "IG @foo", "tg: @foo") — the
 *     label is what makes the platform unambiguous; a bare "@foo" is NOT
 *     extracted (it could be any platform).
 *
 * This module also owns the ONE definition of a standalone handle mention
 * (`mentionsHandleToken`), shared by every deterministic layer that needs to
 * ask "does this text mention this handle as a token?".
 */

export interface SocialHandle {
  platform: string;
  handle: string;
  url: string;
}

export interface DirectIdentifiers {
  emails: string[];
  socialHandles: SocialHandle[];
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Cross-platform handle comparison key: lowercase with the platform-typical
 * separators removed. The same person is `john.doe` on Instagram, `john_doe`
 * on X, `johndoe` on GitHub — separator drift is the most common reason a real
 * cross-platform cluster fails an exact-string match. Also strips a leading @.
 */
export function normalizeHandleKey(handle: string): string {
  return handle.replace(/^@/, "").toLowerCase().replace(/[._-]+/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Canonical standalone-token mention test — the ONE definition shared by
 * every deterministic layer that asks "does this text mention this handle?"
 * (sweep bridges, the identity graph's disclosure edges, corroboration's
 * corpus-mention join, the Twitter alt-account bio triage).
 *
 * It used to be copied per module with three different character classes, so
 * the layers disagreed about what a mention IS: the sweep's copy missed
 * `@handle` (it excluded `@` as the preceding char, contradicting its own
 * docstring) while accepting URL fragments (`/handle/i/`, `id=handle`) and
 * neighbouring handles (`old-handle`, `handle-01` merely naming themselves on
 * their own pages) — each of which manufactured a 0.8-confidence bridge.
 *
 * A mention is the handle with:
 *   BEFORE: start of text, or one char that is neither a word char nor a URL /
 *           handle-structure char. A standalone `@` or `u/` prefix is allowed;
 *           embedded email and URL fragments are not.
 *   AFTER:  not a word char (rejects `handle1`, `handle_x`), and not `.`/`-`
 *           followed by a word char (rejects `handle-01`, `handle.dev` — a
 *           DIFFERENT handle that merely starts with this one). `handle's`,
 *           `handle)`, `handle.` still match.
 *
 * URL fragments are therefore never mentions. A link to a profile is a
 * different, URL-shaped signal and is detected by URL shape instead (see the
 * sweep's profile-link bridges).
 */
export function handleTokenSource(handle: string): string {
  const escaped = escapeRegExp(handle.replace(/^@/, ""));
  return `(^|[^\\w/@=&?.\\-])(@|u/)?(${escaped})(?![\\w/@=&?]|[.\\-]\\w)`;
}

/**
 * Char index of the first standalone-token mention of `handle` in `text`, or
 * -1 when absent. Case-insensitive. Returns the index of the handle itself (not
 * of the boundary char or the `u/` prefix) so callers can snippet around it.
 */
export function findHandleToken(text: string, handle: string): number {
  return compileHandleFinder(handle)(text);
}

/** Compile once when checking the same spelling against a whole corpus. */
export function compileHandleFinder(handle: string) {
  const pattern = handle.replace(/^@/, "") ? new RegExp(handleTokenSource(handle), "i") : null;
  return (text: string): number => {
    const m = text && pattern?.exec(text);
    return m ? m.index + m[1].length + (m[2]?.length ?? 0) : -1;
  };
}

/** Boolean form of findHandleToken. */
export function mentionsHandleToken(text: string, handle: string): boolean {
  return findHandleToken(text, handle) >= 0;
}

/**
 * Optional URL scheme. `https?://` when the author wrote one; a scheme-less
 * profile URL ("github.com/foo") is matched too and canonicalized to https://
 * by the extractor. People write the bare form far more often than the full
 * URL in bios, Reddit posts and link-in-bio pages, and every downstream layer
 * (sweep ranking, GitHub/Twitter pass seeds, the identity graph, corroboration)
 * is seeded from what this extractor recovers.
 */
const SCHEME = "(?:https?:\\/\\/)?";

/**
 * Trailing boundary for a handle captured from a URL: the next char must not
 * be a word char, and must not be `.`/`-` followed by a word char. Without
 * this, `github.com/examplehandle.dev` truncated to the handle `examplehandle`
 * and `x.com/foo-bar` to `foo` — false handles from any URL whose path
 * continues past the platform's handle alphabet.
 */
const TRAIL = "(?!\\w|[.\\-]\\w)";

const SOCIAL_PATTERNS: Array<{
  platform: string;
  pattern: RegExp;
  reject?: RegExp;
}> = [
  {
    platform: "linkedin",
    pattern: new RegExp(
      `${SCHEME}(?:[\\w-]+\\.)?linkedin\\.com/in/([A-Za-z0-9_-]+)${TRAIL}`,
      "gi",
    ),
  },
  {
    platform: "x",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.|mobile\\.)?(?:twitter\\.com|x\\.com)/([A-Za-z0-9_]+)${TRAIL}`,
      "gi",
    ),
    reject:
      /^(home|search|explore|intent|share|hashtag|notifications|messages|settings|i|compose|login|signup|tos|privacy|about)$/i,
  },
  {
    platform: "github",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.)?github\\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})${TRAIL}`,
      "gi",
    ),
    reject:
      /^(issues|pull|search|trending|marketplace|orgs|topics|collections|notifications|settings|new|features|pricing|enterprise|sponsors|readme|about|contact|login|join|signup|security|nonprofit|customer-stories|events|codespaces|copilot)$/i,
  },
  {
    platform: "youtube",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.)?youtube\\.com/(?:@|channel/|user/|c/)([A-Za-z0-9_-]+)${TRAIL}`,
      "gi",
    ),
  },
  {
    platform: "instagram",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.)?instagram\\.com/([A-Za-z0-9_.]+)${TRAIL}`,
      "gi",
    ),
    reject: /^(p|reel|tv|accounts|explore|stories|about|developer)$/i,
  },
  {
    platform: "bluesky",
    pattern: new RegExp(`${SCHEME}(?:www\\.)?bsky\\.app/profile/([A-Za-z0-9_.:-]+)${TRAIL}`, "gi"),
  },
  {
    platform: "reddit",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.|old\\.)?reddit\\.com/(?:u|user)/([A-Za-z0-9_-]+)${TRAIL}`,
      "gi",
    ),
  },
  {
    platform: "hackernews",
    pattern: new RegExp(`${SCHEME}news\\.ycombinator\\.com/user\\?id=([A-Za-z0-9_-]+)${TRAIL}`, "gi"),
  },
  {
    platform: "telegram",
    pattern: new RegExp(`${SCHEME}(?:www\\.)?t\\.me/([A-Za-z0-9_]+)${TRAIL}`, "gi"),
    reject: /^(joinchat|s)$/i,
  },
  {
    platform: "gitlab",
    pattern: new RegExp(
      `${SCHEME}(?:www\\.)?gitlab\\.com/([A-Za-z0-9][A-Za-z0-9_-]+)${TRAIL}`,
      "gi",
    ),
    reject: /^(explore|help|users|projects|search|public|dashboard|admin)$/i,
  },
  {
    platform: "stackoverflow",
    pattern: new RegExp(`${SCHEME}stackoverflow\\.com/users/(\\d+)${TRAIL}`, "gi"),
  },
  {
    platform: "mastodon",
    pattern: new RegExp(
      `${SCHEME}(mastodon\\.[a-z.]+|mstdn\\.[a-z.]+|fosstodon\\.org|hachyderm\\.io|infosec\\.exchange)/@([A-Za-z0-9_]+)${TRAIL}`,
      "gi",
    ),
  },
];

/**
 * Left boundary for a profile URL match: a host glued to a word char or a
 * URL/handle-structure char is part of a LONGER token, not a profile URL.
 * Rejects `notgithub.com/x`, `user@x.com/y`, `pkg.github.io/x`,
 * `path/github.com/x` — all of which become reachable once the scheme is
 * optional.
 */
const URL_LEFT_BOUNDARY_RE = /[\w.@:/\\-]/;

/**
 * Labelled bare @-handles: `Twitter: @foo`, `IG @foo`, `telegram - @foo`,
 * `(twitter) @foo`. The label is what disambiguates the platform — a bare
 * `@foo` is deliberately NOT extracted. Limited to platforms that already have
 * a URL pattern above (so every platform the extractor reads is also one the
 * sweep searches and scrapes).
 */
const LABELLED_AT_RE =
  /\b(twitter|instagram|insta|ig|github|telegram|tg)\b[^\S\r\n]*(?:[:=\-\u2013>]|\bis\b|\bat\b)?[^\S\r\n]*\(?[^\S\r\n]*@([A-Za-z0-9_.-]+)(?![\w@.-])/gi;

const AT_HANDLE_SHAPE: Record<string, RegExp> = {
  x: /^[A-Za-z0-9_]{1,15}$/,
  instagram: /^[A-Za-z0-9_.]{1,30}$/,
  github: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/,
  telegram: /^[A-Za-z0-9_]{1,32}$/,
};

const AT_LABEL_PLATFORM: Record<string, string> = {
  twitter: "x",
  instagram: "instagram",
  insta: "instagram",
  ig: "instagram",
  github: "github",
  telegram: "telegram",
  tg: "telegram",
};

const PROFILE_URL: Record<string, (handle: string) => string> = {
  x: (h) => `https://x.com/${h}`,
  instagram: (h) => `https://instagram.com/${h}`,
  github: (h) => `https://github.com/${h}`,
  telegram: (h) => `https://t.me/${h}`,
};

/** Replace common email obfuscation patterns with the canonical form. */
export function deobfuscateEmails(input: string): string {
  return input
    .replace(/\s*\[\s*at\s*\]\s*/gi, "@")
    .replace(/\s*\(\s*at\s*\)\s*/gi, "@")
    .replace(/\s+at\s+(?=[A-Za-z0-9.-]+\s*(?:\[|\()?\s*dot)/gi, "@")
    .replace(/\s*\[\s*dot\s*\]\s*/gi, ".")
    .replace(/\s*\(\s*dot\s*\)\s*/gi, ".")
    .replace(/\s+dot\s+/gi, ".");
}

/** Pull every email from `text`, de-obfuscated, lowercase, deduped. */
export function extractEmails(text: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  const canon = deobfuscateEmails(text);
  for (const m of canon.matchAll(EMAIL_RE)) {
    const e = m[0].toLowerCase();
    if (e.endsWith("@users.noreply.github.com")) continue;
    if (e.endsWith("@example.com")) continue;
    if (e.endsWith("@email.com")) continue;
    // Reject domain literals like 0.0.0 or 1.2.3 — common false positives.
    if (/^\d+(\.\d+)*$/.test(e.split("@")[1])) continue;
    out.add(e);
  }
  return [...out];
}

/** Pull cross-platform social handles from profile URLs (with or without a
 *  scheme) and labelled `@handle` mentions in `text`. */
export function extractSocialHandles(text: string): SocialHandle[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: SocialHandle[] = [];

  const push = (platform: string, handle: string, url: string): void => {
    const key = `${platform}:${handle.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ platform, handle, url });
  };

  for (const { platform, pattern, reject } of SOCIAL_PATTERNS) {
    // `matchAll` advances lastIndex on global regexes, so reset before reuse.
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      if (m.index > 0 && URL_LEFT_BOUNDARY_RE.test(text[m.index - 1])) continue;
      const baseHandle = platform === "mastodon" ? m[2] : m[1];
      const raw = m[0];
      const schemeless = !/^https?:\/\//i.test(raw);
      // In prose a URL often ends a sentence ("find me on instagram.com/foo.")
      // — drop the sentence punctuation. Full-URL matches are untouched.
      const cleaned = schemeless ? baseHandle.replace(/\.+$/, "") : baseHandle;
      const handle = platform === "mastodon" ? `${cleaned}@${m[1]}` : cleaned;
      if (!cleaned || reject?.test(cleaned)) continue;
      // A scheme-less match is the same profile as its https form — store the
      // canonical URL so downstream evidence is clickable and comparable.
      const url = schemeless ? `https://${raw.slice(0, raw.length - (baseHandle.length - cleaned.length))}` : raw;
      push(platform, handle, url);
    }
  }

  const rejectByPlatform = new Map(
    SOCIAL_PATTERNS.filter((p) => p.reject).map((p) => [p.platform, p.reject!]),
  );
  LABELLED_AT_RE.lastIndex = 0;
  for (const m of text.matchAll(LABELLED_AT_RE)) {
    const platform = AT_LABEL_PLATFORM[m[1].toLowerCase()];
    const handle = m[2].replace(/\.+$/, "");
    if (!AT_HANDLE_SHAPE[platform].test(handle) || rejectByPlatform.get(platform)?.test(handle)) continue;
    push(platform, handle, PROFILE_URL[platform](handle));
  }

  return out;
}

/**
 * Run extraction over a corpus of texts, dedupe, and drop the audited Reddit
 * account so we don't "discover" the handle we were given.
 */
export function extractDirectIdentifiers(
  texts: string[],
  auditedUsername?: string,
): DirectIdentifiers {
  const corpus = texts.join("\n\n");
  const emails = extractEmails(corpus);
  let handles = extractSocialHandles(corpus);

  if (auditedUsername) {
    const audited = auditedUsername.toLowerCase();
    handles = handles.filter((h) => {
      if (h.platform === "reddit" || h.platform === "hackernews") {
        return h.handle.toLowerCase() !== audited;
      }
      return true;
    });
  }

  return { emails, socialHandles: handles };
}

/** Render a "direct identifiers extracted" markdown block (concrete leaks). */
export function renderDirectIdentifiersBlock(
  di: DirectIdentifiers | undefined,
): string {
  if (!di) return "";
  if (di.emails.length === 0 && di.socialHandles.length === 0) return "";

  const lines: string[] = [];
  lines.push(`## Direct Identifiers Extracted`);
  lines.push("");
  lines.push(
    `*Concrete leaks pulled by regex from the item bodies and report text — these always surface regardless of LLM behavior.*`,
  );
  lines.push("");

  if (di.emails.length > 0) {
    lines.push(`**Emails**`);
    for (const e of di.emails) lines.push(`- ✉ \`${e}\``);
    lines.push("");
  }

  if (di.socialHandles.length > 0) {
    lines.push(`**Cross-platform handles**`);
    lines.push("");
    lines.push(`| Platform | Handle | URL |`);
    lines.push(`|----------|--------|-----|`);
    for (const h of di.socialHandles) {
      lines.push(`| ${h.platform} | \`${h.handle}\` | ${h.url} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/** Render identifiers that appear ONLY in model text (not in the deterministic
 *  extraction) as a clearly-labeled "unverified" block. Returns "" when the
 *  model mentioned nothing beyond what the deterministic layers already
 *  captured. Keeps hallucinated/paraphrased values visibly separate from
 *  verified leaks. */
export function renderModelMentionedBlock(
  modelIds: DirectIdentifiers | undefined,
  deterministicIds: DirectIdentifiers | undefined,
): string {
  if (!modelIds) return "";
  const det = new Set<string>([
    ...(deterministicIds?.emails ?? []),
    ...(deterministicIds?.socialHandles ?? []).map((h) => `${h.platform}:${h.handle.toLowerCase()}`),
  ]);
  const emails = modelIds.emails.filter((e) => !det.has(e));
  const handles = modelIds.socialHandles.filter(
    (h) => !det.has(`${h.platform}:${h.handle.toLowerCase()}`),
  );
  if (emails.length === 0 && handles.length === 0) return "";
  const lines: string[] = [];
  lines.push(`## Model-Mentioned Identifiers (Unverified)`);
  lines.push(
    `*These identifiers appear ONLY in the model's narrative report, not in the deterministic corpus/web/GitHub extraction. Treat as leads to verify, not as confirmed leaks — the model may paraphrase or invent them.*`,
  );
  lines.push("");
  for (const e of emails) lines.push(`- ✉ (model-mentioned) \`${e}\``);
  for (const h of handles) lines.push(`- (model-mentioned) ${h.platform}: \`${h.handle}\` — ${h.url}`);
  return lines.join("\n");
}
