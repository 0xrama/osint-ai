import { describe, expect, test } from "bun:test";
import { deobfuscateEmails, extractDirectIdentifiers, extractEmails, extractSocialHandles, findHandleToken, mentionsHandleToken, renderModelMentionedBlock } from "./extract.ts";

describe("deterministic identifier extraction", () => {
  test("deobfuscates and filters common email false positives", () => {
    const text = "Reach me at Jane [at] Example [dot] ORG, no-reply@users.noreply.github.com, test@example.com, root@1.2.3";
    expect(deobfuscateEmails("jane (at) example (dot) org")).toBe("jane@example.org");
    expect(extractEmails(text)).toEqual(["jane@example.org"]);
  });

  test("extracts social profile handles and rejects common platform routes", () => {
    const handles = extractSocialHandles([
      "https://github.com/octocat",
      "https://github.com/issues",
      "https://x.com/search",
      "https://twitter.com/some_user/status/1",
      "https://linkedin.com/in/jane-doe",
      "https://instagram.com/accounts/login",
    ].join("\n"));

    expect(handles.map((h) => `${h.platform}:${h.handle}`)).toEqual([
      "linkedin:jane-doe",
      "x:some_user",
      "github:octocat",
    ]);
  });

  test("drops the audited reddit handle from direct identifiers", () => {
    const result = extractDirectIdentifiers([
      "https://old.reddit.com/user/target_user",
      "https://github.com/target-user",
      "https://reddit.com/u/other_user",
    ], "target_user");

    expect(result.socialHandles.map((h) => `${h.platform}:${h.handle}`)).toEqual([
      "github:target-user",
      "reddit:other_user",
    ]);
  });
});

describe("model-mentioned identifiers stay unverified and separate", () => {
  test("a model-only email is rendered as unverified; a deterministic one is omitted from the block", () => {
    const deterministic = extractDirectIdentifiers(["real@gmail.com https://github.com/realhandle"], "u");
    // The model mentioned a hallucinated email + the real one + a new handle.
    const modelMentioned = extractDirectIdentifiers(
      ["report text: hallucinated@fake.com real@gmail.com https://x.com/newhandle"],
      "u",
    );
    const block = renderModelMentionedBlock(modelMentioned, deterministic);
    // hallucinated + newhandle are model-only → appear, clearly labeled.
    expect(block).toContain("hallucinated@fake.com");
    expect(block).toContain("newhandle");
    expect(block).toContain("Model-Mentioned");
    // real@gmail.com is also deterministic → must NOT clutter the unverified block.
    expect(block).not.toContain("real@gmail.com");
    expect(block).not.toContain("realhandle");
  });

  test("returns empty when the model mentioned nothing beyond deterministic layers", () => {
    const deterministic = extractDirectIdentifiers(["real@gmail.com"], "u");
    const modelMentioned = extractDirectIdentifiers(["real@gmail.com"], "u");
    expect(renderModelMentionedBlock(modelMentioned, deterministic)).toBe("");
  });
});

describe("canonical handle-mention rule (handleTokenSource)", () => {
  const H = "examplehandle";

  test("standalone tokens count, including the @-mention form the sweep used to miss", () => {
    for (const t of [
      "Previously known as examplehandle.",
      "My old account is @examplehandle, follow it.",
      "Previously [examplehandle] on reddit.",
      "examplehandle's old posts",
      "I also post as u/examplehandle on reddit.",
    ]) {
      expect(mentionsHandleToken(t, H)).toBe(true);
    }
  });

  test("URL fragments and neighbouring handles do NOT count", () => {
    for (const t of [
      "imgur.com/examplehandle/i/abc",
      "tracking?id=examplehandle&x=1",
      "see /examplehandle/i/x for the mirror",
      "github.com/examplehandle-01",
      "old-examplehandle was here",
      "examplehandle.dev",
      "examplehandle1",
      "examplehandle_alt",
      "xexamplehandley",
    ]) {
      expect(mentionsHandleToken(t, H)).toBe(false);
    }
  });

  test("findHandleToken returns the index of the handle itself (not the boundary or u/ prefix)", () => {
    const at = "go @examplehandle now";
    expect(at.slice(findHandleToken(at, H))).toBe("examplehandle now");
    const u = "as u/examplehandle on reddit";
    expect(u.slice(findHandleToken(u, H))).toBe("examplehandle on reddit");
    expect(findHandleToken("nothing here", H)).toBe(-1);
    expect(findHandleToken("@examplehandle", "")).toBe(-1);
  });
});

describe("extractor recall: scheme-less URLs and labelled @-handles", () => {
  const key = (t: string) => extractSocialHandles(t).map((h) => `${h.platform}:${h.handle} ${h.url}`);

  test("scheme-less profile URLs are extracted and canonicalized to https://", () => {
    expect(key("GitHub: github.com/octocat")).toEqual(["github:octocat https://github.com/octocat"]);
    // A sentence-ending period is prose, not part of the handle.
    expect(key("find me on x.com/some_user.")).toEqual(["x:some_user https://x.com/some_user"]);
  });

  test("labelled bare @-handles are extracted; an unlabelled @ is not", () => {
    expect(key("Twitter: @new_dev\nIG (@photo_dev)\ntelegram - @tg_dev\nand a bare @ambiguous")).toEqual([
      "x:new_dev https://x.com/new_dev",
      "instagram:photo_dev https://instagram.com/photo_dev",
      "telegram:tg_dev https://t.me/tg_dev",
    ]);
  });

  test("a host glued to a longer token is not a profile URL", () => {
    expect(key("notgithub.com/nope pkg.github.io/nope2 user@x.com/nope3 path/t.me/nope4")).toEqual([]);
  });

  test("a URL whose path continues past the handle alphabet does not truncate into a false handle", () => {
    expect(key("github.com/examplehandle.dev x.com/foo-bar")).toEqual([]);
  });

  test("both forms of the same profile dedupe to one handle", () => {
    expect(key("twitter @octocat and https://x.com/octocat")).toEqual(["x:octocat https://x.com/octocat"]);
  });

  test("platform route rejects still apply to the new forms", () => {
    expect(key("twitter @home github.com/search")).toEqual([]);
  });

  test("full-URL behaviour is unchanged", () => {
    expect(key("https://twitter.com/some_user/status/1")).toEqual(["x:some_user https://twitter.com/some_user"]);
  });
});
