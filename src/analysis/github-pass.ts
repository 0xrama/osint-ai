/**
 * Deterministic GitHub identity pass.
 *
 * Scraping github.com through a search engine is the slow, lossy way to read
 * GitHub. The public REST API (no auth needed, 60 req/h unauth; GITHUB_TOKEN
 * raises it far past what one audit uses) returns things no scraper reliably
 * gets:
 *
 *   - GET /users/<login>            → real name, company, location, blog,
 *                                     bio, public email, twitter handle,
 *                                     account creation date
 *   - GET /repos/<o>/<r>/commits    → commit-author name + email. Git metadata
 *                                     leaks REAL names and emails constantly —
 *                                     people configure git with their real
 *                                     identity once and it rides every commit
 *                                     forever. This is one of the strongest
 *                                     attribution anchors available anywhere.
 *
 * Runs AFTER the web sweep (it is seeded with the sweep's ranked handles plus
 * the audited username) so the deterministic graph expansion goes:
 * Reddit handle → web sweep → cross-platform handles → GitHub identity details.
 *
 * All errors are swallowed per-request: a 404 (handle not on GitHub) or a rate
 * limit must never abort a run. On 403/429 the pass records `rateLimited` and
 * stops politely instead of hammering the API.
 */

import { ioConcurrency, mapPool } from "./concurrency.ts";
import { isContentlessEmail } from "./text-heuristics.ts";
import { activeRunControl, combineSignals, ScanAbortedError, throwIfScanAborted } from "../runtime/run-control.ts";

export interface GitHubCommitAuthor {
  name: string;
  email: string;
  /** Repo the commit came from (owner/repo). */
  repo: string;
  /** ISO date of the most recent commit seen with this identity. */
  date?: string;
  /** The GitHub login the commit was attributed to (always equals the probed
   *  account login — see fetchCommitAuthors' author-login verification). */
  attributedLogin: string;
}

export interface GitHubIdentity {
  login: string;
  url: string;
  name?: string;
  company?: string;
  location?: string;
  blog?: string;
  email?: string;
  bio?: string;
  twitterUsername?: string;
  /** ISO date the GitHub account was created. */
  accountCreated?: string;
  /** Distinct git commit-author identities found across their recent repos,
   *  each VERIFIED as the account owner via the commit's GitHub author login
   *  (collaborator/bot commits are excluded — see fetchCommitAuthors). */
  commitAuthors: GitHubCommitAuthor[];
  /** Commit-attribution accounting for transparency: how many commits were
   *  scanned vs. how many were confirmed authored by THIS account. */
  commitStats: { scanned: number; attributed: number; excluded: number };
}

export interface GitHubPassResult {
  /** Logins whose profile request was actually ISSUED (valid-shape, deduped,
   *  budget/rate-limit aware) — a handle the budget gate skipped is not here,
   *  so the rendered "N login(s) probed" cannot overstate coverage. */
  queried: string[];
  identities: GitHubIdentity[];
  /** True if the pass stopped early because GitHub rate-limited us. */
  rateLimited: boolean;
}

const UA = "osint-ai/2.0 (research; github identity pass)";
const TIMEOUT_MS = 10_000;

/** GitHub login shape: no underscores/dots, ≤39 chars. Other platforms' handles
 * (john.doe, john_doe) are simply not GitHub logins — skip them pre-flight. */
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function headers(): Record<string, string> {
  return {
    "User-Agent": UA,
    Accept: "application/vnd.github+json",
    // Optional: unauth is 60 req/h; a token makes the pass robust on big sweeps.
    ...(process.env.GITHUB_TOKEN
      ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
      : {}),
  };
}

async function ghGet(
  url: string,
): Promise<{ status: number; json: any } | null> {
  // Scan-budget seam: each GitHub REST call is one outbound request, and the
  // request carries the scan signal so a cancel/deadline aborts it.
  const runControl = activeRunControl();
  runControl?.acquireOutbound(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const combined = combineSignals(controller.signal, runControl?.signal);
  try {
    const res = await fetch(url, { headers: headers(), signal: combined.signal });
    if (res.status === 404) return { status: 404, json: null };
    if (!res.ok) return { status: res.status, json: null };
    return { status: res.status, json: await res.json() };
  } catch (err) {
    // An aborted scan must stop the pass, not degrade into "handle absent".
    throwIfScanAborted(err);
    return null;
  } finally {
    combined.dispose();
    clearTimeout(timer);
  }
}



/** Pure: filter raw GitHub commit objects down to those confirmed authored by
 *  `login` via the commit's resolved GitHub `author.login`. Collaborator / bot /
 *  unlinked-author commits are excluded so their identities can never be
 *  attributed to the probed account. Exported for deterministic unit testing. */
export function selectOwnerCommits(
  commits: any[],
  login: string,
  repo: string,
  seen = new Set<string>(),
): { authors: GitHubCommitAuthor[]; scanned: number; excluded: number } {
  const ownerLoginLc = login.toLowerCase();
  const authors: GitHubCommitAuthor[] = [];
  let scanned = 0;
  let excluded = 0;
  for (const c of commits) {
    scanned++;
    const name = String(c?.commit?.author?.name ?? "").trim();
    const email = String(c?.commit?.author?.email ?? "").trim();
    if (!name) continue;
    // The GitHub commits API resolves each commit to a GitHub user
    // (`c.author.login`) via the commit's configured email. ONLY commits whose
    // resolved author is THIS account can be attributed to the subject.
    const authorLogin = String(c?.author?.login ?? "").toLowerCase();
    if (authorLogin !== ownerLoginLc || /\[bot\]$/i.test(name)) {
      excluded++;
      continue;
    }
    const key = `${name.toLowerCase()} <${email.toLowerCase()}>`;
    if (seen.has(key)) continue;
    seen.add(key);
    const date = c?.commit?.author?.date;
    authors.push({
      name,
      email: isContentlessEmail(email) ? "" : email,
      repo,
      date: typeof date === "string" ? date : undefined,
      attributedLogin: login,
    });
  }
  return { authors, scanned, excluded };
}

async function fetchCommitAuthors(
  login: string,
  reposPerUser = 3,
  commitsPerRepo = 8,
  ghGetFn: typeof ghGet = ghGet,
): Promise<{ authors: GitHubCommitAuthor[]; stats: GitHubIdentity["commitStats"] }> {
  const reposRes = await ghGetFn(
    `https://api.github.com/users/${encodeURIComponent(login)}/repos?sort=pushed&per_page=10`,
  );
  if (!reposRes?.json || !Array.isArray(reposRes.json)) {
    return { authors: [], stats: { scanned: 0, attributed: 0, excluded: 0 } };
  }

  const repos = reposRes.json
    .filter((r: any) => !r?.fork && typeof r?.full_name === "string")
    .slice(0, reposPerUser) as Array<{ full_name: string }>;

  // Repo commit pages are independent reads, so they fetch concurrently. The
  // owner-commit selection below then runs serially over the responses in
  // repos order, because `seen` dedupes the same commit author across repos and
  // the surviving `repo` attribution must not depend on response arrival order.
  const responses = await mapPool(repos, ioConcurrency(3), (repo) =>
    ghGetFn(`https://api.github.com/repos/${repo.full_name}/commits?per_page=${commitsPerRepo}`).catch(
      (err) => {
        if (err instanceof ScanAbortedError) throw err;
        return null;
      },
    ),
  );

  const seen = new Set<string>();
  const out: GitHubCommitAuthor[] = [];
  let scanned = 0;
  let excluded = 0;
  for (let i = 0; i < repos.length; i++) {
    const commitsRes = responses[i];
    if (!commitsRes?.json || !Array.isArray(commitsRes.json)) continue;
    const pick = selectOwnerCommits(commitsRes.json, login, repos[i].full_name, seen);
    out.push(...pick.authors);
    scanned += pick.scanned;
    excluded += pick.excluded;
  }
  return {
    authors: out,
    stats: { scanned, attributed: out.length, excluded },
  };
}

/** Dependency-injection seams for the GitHub pass. Defaults hit the real
 *  GitHub REST API; tests/eval inject deterministic fakes. */
export interface GitHubPassDeps {
  ghGet?: (url: string) => Promise<{ status: number; json: any } | null>;
}

/** Options for one pass. `maxRequests` is the shared request budget (see
 *  runGitHubPass); tests set it small to pin the budget contract. */
export interface GitHubPassOptions {
  maxSeeds?: number;
  reposPerUser?: number;
  maxRequests?: number;
  deps?: GitHubPassDeps;
}

/** Budget for a whole pass. One pass over the default 8 seeds costs at most
 *  8 × (1 profile + 1 repo list + 3 commit pages) = 40 requests, so that is the
 *  unauth ceiling — it covers a full pass and still leaves the alt-lead
 *  closure's re-run (a handful of handles) room before the hourly wall, where a
 *  403 stops the pass politely rather than letting it burn the rest of the hour.
 *  A token lifts the ceiling far past anything one audit spends. */
export function defaultRequestBudget(): number {
  return process.env.GITHUB_TOKEN ? 400 : 40;
}

/** Build a GitHubPassDeps from eval fixture inputs. */
export function buildGitHubDepsFromFixture(
  profiles: Record<string, any>,
  commits: Record<string, Array<{ commit: { author: { name: string; email: string; date?: string } }; author: { login: string } | null }>>,
): GitHubPassDeps {
  return {
    ghGet: async (url) => {
      // Route order matters: `/users/<login>/repos` must be matched BEFORE
      // the bare `/users/<login>` profile route. With the profile route first,
      // the repo-list request was answered with the profile object, so
      // fetchCommitAuthors saw a non-array and every commit-author path ran
      // empty — the eval's collaborator-commit invariant passed vacuously
      // (no OWNER identities surfaced either).
      const repoMatch = url.match(/\/repos\/([^/]+\/[^/]+)\/commits/);
      if (repoMatch) {
        const repo = repoMatch[1];
        const repoCommits = commits[repo];
        return repoCommits ? { status: 200, json: repoCommits } : { status: 200, json: [] };
      }
      const userReposMatch = url.match(/\/users\/([^/?]+)\/repos/);
      if (userReposMatch) {
        const login = userReposMatch[1].toLowerCase();
        const ownedRepos = Object.keys(commits).filter((r) => r.toLowerCase().startsWith(`${login}/`));
        return { status: 200, json: ownedRepos.map((full_name) => ({ full_name })) };
      }
      const userMatch = url.match(/\/users\/([^/?]+)/);
      if (userMatch) {
        const login = userMatch[1];
        const profile = profiles[login];
        return profile ? { status: 200, json: { ...profile, login } } : { status: 404, json: null };
      }
      return { status: 404, json: null };
    },
  };
}

/**
 * Run the GitHub identity pass over a set of seed handles (typically the web
 * sweep's bridge/cluster/username-tier handles + the audited username).
 */
export async function runGitHubPass(
  seeds: string[],
  opts: GitHubPassOptions = {},
  onProgress?: (msg: string) => void,
): Promise<GitHubPassResult> {
  const maxSeeds = opts.maxSeeds ?? 8;
  const reposPerUser = opts.reposPerUser ?? 3;

  // Dedupe case-insensitively, keep the most lowercase-shaped variant seen
  // (GitHub logins are case-insensitive; the API canonicalizes for us anyway).
  const seen = new Map<string, string>();
  for (const raw of seeds) {
    const h = raw.replace(/^@/, "").trim();
    if (!LOGIN_RE.test(h)) continue;
    const key = h.toLowerCase();
    if (!seen.has(key)) seen.set(key, h);
  }
  const logins = [...seen.values()].slice(0, maxSeeds);

  const identities: GitHubIdentity[] = [];
  let rateLimited = false;
  // Logins whose PROFILE request was actually issued. `queried` reports this,
  // not the selected list: a login skipped by the budget gate or the rate-limit
  // flag was never looked at, and the report must not claim it was probed.
  const probed: string[] = [];
  onProgress?.(`[github-pass] Probing ${logins.length} handle(s) on the GitHub API...`);

  const doGhGet = opts.deps?.ghGet ?? ghGet;

  // ONE request budget for every GitHub lookup in this pass — profiles, repo
  // lists and commit pages alike — not a per-login allowance. Two reasons:
  //   - unauth GitHub is 60 req/h and the alt-lead closure runs this pass a
  //     second time in the same audit, so per-login budgets multiply into a
  //     wall that ends both passes mid-way (the old sequential loop inherited
  //     the global wall from being serial; the pooled version does not).
  //   - a budget also caps the BURST. Eight logins at concurrency 4 are 4
  //     profile reads plus 4 sub-fans of up to 4 commit reads; nothing in the
  //     pool knows the total, so a shared counter is the only place that does.
  let budget = Math.max(0, opts.maxRequests ?? defaultRequestBudget());
  let requests = 0;
  const gatedGhGet = async (url: string): Promise<{ status: number; json: any } | null> => {
    // The same gate covers `rateLimited`: once GitHub pushes back, in-flight
    // probes stop issuing commit reads instead of finishing their fan-out.
    if (rateLimited || budget <= 0) return null;
    budget--;
    requests++;
    const res = await doGhGet(url).catch((err) => {
      if (err instanceof ScanAbortedError) throw err;
      return null;
    });
    if (res && (res.status === 403 || res.status === 429)) rateLimited = true;
    return res;
  };

  // Logins are independent probes, so they run concurrently (the per-login
  // cost is 1 profile + up to 10 repo-commit reads). Results are assembled in
  // logins order afterwards to keep the identity list deterministic. A shared
  // `rateLimited` flag stops new probes as soon as GitHub pushes back, which
  // preserves the polite-stop behavior of the old sequential loop.
  const probes = await mapPool(logins, ioConcurrency(3), async (login) => {
    if (rateLimited || budget <= 0) return { login } as const;
    const userRes = await gatedGhGet(
      `https://api.github.com/users/${encodeURIComponent(login)}`,
    );
    if (!userRes) return { login } as const;
    probed.push(login); // the request was issued, whatever the status
    if (userRes.status === 403 || userRes.status === 429) {
      rateLimited = true;
      return { login, rateLimited: true } as const;
    }
    if (userRes.status !== 200 || !userRes.json) return { login } as const; // 404: not on GitHub

    const u = userRes.json;
    const { authors: commitAuthors, stats: commitStats } = await fetchCommitAuthors(login, reposPerUser, 8, gatedGhGet);
    return {
      login,
      identity: {
        login: String(u.login ?? login),
        url: String(u.html_url ?? `https://github.com/${login}`),
        name: u.name ? String(u.name) : undefined,
        company: u.company ? String(u.company) : undefined,
        location: u.location ? String(u.location) : undefined,
        blog: u.blog ? String(u.blog) : undefined,
        email: u.email ? String(u.email).toLowerCase() : undefined,
        bio: u.bio ? String(u.bio) : undefined,
        twitterUsername: u.twitter_username ? String(u.twitter_username) : undefined,
        accountCreated: u.created_at ? String(u.created_at).slice(0, 10) : undefined,
        commitAuthors,
        commitStats,
      } satisfies GitHubIdentity,
      firstName: u.name ? String(u.name) : undefined,
      firstEmail: u.email ? String(u.email) : undefined,
      firstBlog: u.blog ? String(u.blog) : undefined,
      commitCount: commitAuthors.length,
      excluded: commitStats.excluded,
    } as const;
  });

  for (const p of probes) {
    if ("rateLimited" in p && p.rateLimited) {
      onProgress?.(`[github-pass] Rate-limited by GitHub (60 req/h unauth); set GITHUB_TOKEN to raise the cap.`);
      continue;
    }
    if (!("identity" in p) || !p.identity) continue;
    identities.push(p.identity);
    const leaks = [
      p.firstName ? `name=${p.firstName}` : null,
      p.firstEmail ? `email=${p.firstEmail}` : null,
      p.firstBlog ? `blog=${p.firstBlog}` : null,
      p.commitCount > 0 ? `${p.commitCount} commit identity(ies)` : null,
    ].filter(Boolean).join(", ");
    const excl = p.excluded > 0 ? ` (${p.excluded} collaborator/bot commit(s) excluded)` : "";
    onProgress?.(`[github-pass] ${p.login}: ✔ profile found${leaks ? ` — ${leaks}` : " (no leaked fields)"}${excl}`);
  }

  if (budget <= 0 && !rateLimited) {
    const skipped = logins.length - probed.length;
    onProgress?.(
      `[github-pass] Request budget spent (${requests} request(s), ${logins.length} handle(s) selected, ${skipped} not probed) — stopping before GitHub rate-limits the rest of the audit.`,
    );
  }

  return { queried: probed, identities, rateLimited };
}

/**
 * Convert the pass output into report-level identifier shapes: the public
 * profile email + every commit-author email, plus the linked twitter handle.
 * Deliberately duplicates shape with extract.ts results so the pipeline merge
 * dedupes them naturally.
 */
export function gitHubIdentifiers(result: GitHubPassResult): {
  emails: string[];
  socialHandles: Array<{ platform: string; handle: string; url: string }>;
} {
  const emails = new Set<string>();
  const handles: Array<{ platform: string; handle: string; url: string }> = [];
  const seenHandle = new Set<string>();
  for (const id of result.identities) {
    if (id.email) emails.add(id.email);
    for (const ca of id.commitAuthors) {
      if (ca.email) emails.add(ca.email.toLowerCase());
    }
    // The GitHub profile itself is a confirmed handle for this login.
    const ghKey = `github:${id.login.toLowerCase()}`;
    if (!seenHandle.has(ghKey)) {
      seenHandle.add(ghKey);
      handles.push({ platform: "github", handle: id.login, url: id.url });
    }
    if (id.twitterUsername) {
      const twKey = `x:${id.twitterUsername.toLowerCase()}`;
      if (!seenHandle.has(twKey)) {
        seenHandle.add(twKey);
        handles.push({
          platform: "x",
          handle: id.twitterUsername,
          url: `https://x.com/${id.twitterUsername}`,
        });
      }
    }
  }
  return { emails: [...emails], socialHandles: handles };
}

/** Render the pass as a markdown report block (LLM-independent). */
export function renderGitHubBlock(result: GitHubPassResult): string {
  if (result.identities.length === 0) return "";
  const lines: string[] = [];
  lines.push(`## GitHub Identity Pass`);
  lines.push(
    `*LLM-independent GitHub REST API pass over the sweep's handles — profile fields (name/company/location/blog/email) plus git commit-author identities. ${result.queried.length} login(s) probed, ${result.identities.length} found.*${result.rateLimited ? " ⚠️ stopped early (GitHub rate limit; set GITHUB_TOKEN to raise it)" : ""}`,
  );
  lines.push("");

  for (const id of result.identities) {
    lines.push(`### [\`${id.login}\`](${id.url})`);
    const fields: Array<[string, string | undefined]> = [
      ["Name", id.name],
      ["Company", id.company],
      ["Location", id.location],
      ["Blog / site", id.blog],
      ["Public email", id.email],
      ["Twitter/X", id.twitterUsername ? `@${id.twitterUsername}` : undefined],
      ["Bio", id.bio],
      ["Account created", id.accountCreated],
    ];
    for (const [label, value] of fields) {
      if (value) lines.push(`- **${label}:** ${value}`);
    }
    if (id.commitAuthors.length > 0) {
      lines.push(`- **Commit-author identities** (git metadata leaks the configured real name/email; each verified as authored by this account via its GitHub login):`);
      for (const ca of id.commitAuthors.slice(0, 6)) {
        lines.push(
          `  - \`${ca.name}${ca.email ? ` <${ca.email}>` : ""}\` — [${ca.repo}](https://github.com/${ca.repo})${ca.date ? ` (${ca.date.slice(0, 10)})` : ""}`,
        );
      }
    }
    if (id.commitStats && (id.commitStats.excluded > 0 || id.commitStats.scanned > 0)) {
      lines.push(
        `- *Commit attribution:* ${id.commitStats.scanned} commit(s) scanned, ${id.commitStats.attributed} confirmed authored by \`${id.login}\`${id.commitStats.excluded > 0 ? `, ${id.commitStats.excluded} collaborator/bot commit(s) excluded` : ""}.`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** Render the pass as GROUND-TRUTH context for the synthesis/live agent. */
export function renderGitHubContextForPrompt(result: GitHubPassResult, auditedUsername?: string): string {
  const withLeaks = result.identities.filter(
    (id) =>
      id.name || id.email || id.blog || id.commitAuthors.length > 0 ||
      id.company || id.location || id.twitterUsername,
  );
  if (withLeaks.length === 0) return "";

  const lines: string[] = [];
  lines.push("=== GITHUB IDENTITY PASS (GROUND TRUTH — from the GitHub REST API, no LLM) ===");
  lines.push("These profile fields and commit-author identities come straight from GitHub's API. They are observations about the GitHub account. Attribute them to the Reddit user only when independent evidence connects the accounts.");
  lines.push("");
  for (const id of withLeaks) {
    lines.push(`- GitHub ${id.url}`);
    if (id.name) lines.push(`    real-name field: "${id.name}"`);
    if (id.company) lines.push(`    company: ${id.company}`);
    if (id.location) lines.push(`    location: ${id.location}`);
    if (id.blog) lines.push(`    personal site: ${id.blog}`);
    if (id.email) lines.push(`    public email: ${id.email}`);
    if (id.twitterUsername) {
      const isBridge = auditedUsername && id.twitterUsername.toLowerCase() === auditedUsername.toLowerCase();
      lines.push(`    linked X/Twitter: @${id.twitterUsername}`);
      if (isBridge && id.login.toLowerCase() !== auditedUsername.toLowerCase()) {
        lines.push(`    USERNAME MATCH: This GitHub account (${id.login}) links to @${id.twitterUsername}, which matches the audited Reddit username. The linked X account's username is a match, not evidence by itself that either account belongs to the Reddit user.`);
      }
    }
    for (const ca of id.commitAuthors.slice(0, 4)) {
      lines.push(`    git commit author: "${ca.name}${ca.email ? ` <${ca.email}>` : ""}" (repo ${ca.repo})`);
    }
  }
  lines.push("");
  lines.push("=== END GITHUB LEADS ===");
  lines.push("");
  return lines.join("\n");
}
