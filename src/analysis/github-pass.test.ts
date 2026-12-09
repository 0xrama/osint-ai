import { describe, expect, test } from "bun:test";
import { runGitHubPass, selectOwnerCommits } from "./github-pass.ts";

/** Build a GitHub commits-API-shaped object from the git-author fields + the
 *  resolved GitHub author login (what the API returns as `c.author`). */
function commit(name: string, email: string, authorLogin: string | null, date = "2024-01-01T00:00:00Z") {
  return {
    sha: `${name}-${authorLogin}`.toLowerCase(),
    commit: { author: { name, email, date } },
    author: authorLogin ? { login: authorLogin } : null,
  };
}

describe("selectOwnerCommits (author-login verification)", () => {
  test("attributes only commits whose GitHub author login matches the account", () => {
    const res = selectOwnerCommits(
      [
        commit("Jane Doe", "jane@personal.com", "janedoe"), // owner
        commit("Random Collaborator", "collab@corp.com", "collab"), // collaborator
        commit("Jane Doe", "jane@personal.com", "janedoe"), // owner dup (deduped)
      ],
      "janedoe",
      "janedoe/repo",
    );
    expect(res.authors.length).toBe(1);
    expect(res.authors[0].name).toBe("Jane Doe");
    expect(res.authors[0].email).toBe("jane@personal.com");
    expect(res.authors[0].attributedLogin).toBe("janedoe");
    expect(res.scanned).toBe(3);
    expect(res.excluded).toBe(1);
    expect(res.authors.length).toBe(res.scanned - res.excluded - 1 /* deduped owner */);
  });

  test("collaborator identities are NOT attributed to the subject", () => {
    const res = selectOwnerCommits(
      [
        commit("Collaborator One", "one@corp.com", "one"),
        commit("Collaborator Two", "two@corp.com", "two"),
      ],
      "janedoe",
      "janedoe/repo",
    );
    expect(res.authors).toEqual([]);
    expect(res.excluded).toBe(2);
    expect(res.scanned).toBe(2);
  });

  test("commits with no resolvable GitHub author (null) are excluded", () => {
    const res = selectOwnerCommits(
      [commit("Unlinked Author", "ghost@nowhere.com", null)],
      "janedoe",
      "janedoe/repo",
    );
    expect(res.authors).toEqual([]);
    expect(res.excluded).toBe(1);
  });

  test("bot commits are excluded even if author login somehow matches", () => {
    const res = selectOwnerCommits(
      [commit("dependabot[bot]", "support@github.com", "janedoe")],
      "janedoe",
      "janedoe/repo",
    );
    expect(res.authors).toEqual([]);
    expect(res.excluded).toBe(1);
  });

  test("noreply emails are blanked but the name identity is still recorded", () => {
    const res = selectOwnerCommits(
      [commit("Jane Doe", "12345+janedoe@users.noreply.github.com", "janedoe")],
      "janedoe",
      "janedoe/repo",
    );
    expect(res.authors.length).toBe(1);
    expect(res.authors[0].email).toBe(""); // contentless email blanked
    expect(res.authors[0].name).toBe("Jane Doe");
  });
});

describe("runGitHubPass — shared request budget", () => {
  const notFound = async (url: string, calls: string[]) => {
    calls.push(url);
    return { status: 404, json: null };
  };

  test("every lookup draws from ONE budget (profiles, repo lists, commit pages)", async () => {
    const calls: string[] = [];
    const res = await runGitHubPass(
      ["alpha1", "bravo2", "charlie3", "delta4", "echo5", "foxtrot6"],
      { maxSeeds: 6, maxRequests: 3, deps: { ghGet: (url) => notFound(url, calls) } },
      () => {},
    );
    expect(calls.length).toBe(3);
    expect(res.identities).toEqual([]);
    // `queried` is what was actually requested, not the six selected seeds —
    // the rendered "N login(s) probed" must not overstate coverage.
    expect(res.queried).toEqual(["alpha1", "bravo2", "charlie3"]);
    // A self-imposed stop is not a rate limit; the report must not claim one.
    expect(res.rateLimited).toBe(false);
  });

  test("commit reads are gated by the same budget as profile reads", async () => {
    const calls: string[] = [];
    const ghGet = async (url: string) => {
      calls.push(url);
      if (/\/users\/alpha$/.test(url)) {
        return { status: 200, json: { login: "alpha", html_url: "https://github.com/alpha" } };
      }
      if (/\/users\/alpha\/repos/.test(url)) {
        return { status: 200, json: [{ full_name: "alpha/repo", fork: false }] };
      }
      return { status: 200, json: [] };
    };
    const res = await runGitHubPass(["alpha"], { maxRequests: 2, deps: { ghGet } }, () => {});
    expect(calls.length).toBe(2); // profile + repo list; the commit page was refused
    expect(res.queried).toEqual(["alpha"]);
    expect(res.identities.length).toBe(1);
    expect(res.identities[0].commitAuthors).toEqual([]);
  });
});
