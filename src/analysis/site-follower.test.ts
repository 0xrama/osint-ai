/**
 * Personal-site link follower: destination allowlist + request budget.
 *
 * Both properties are security/behaviour contracts, not incidental details:
 *   - the URL being followed is attacker-controlled (a scraped page, a GitHub
 *     `blog` field, an X profile's `url`), so neither a loopback/LAN/metadata
 *     literal NOR a hostname that RESOLVES to one may be fetched, including
 *     through a redirect;
 *   - the timeout must span the body read, and the text budget must bound the
 *     FETCHES — not just the assembled text, or a root page that fills the
 *     budget still pays for five sub-page requests.
 *
 * The resolver is injected (`lookup`) so the tests never touch DNS.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { followWebsite, isAllowedDestination, isLiteralDestinationAllowed } from "./site-follower.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("isLiteralDestinationAllowed (literal host layer)", () => {
  test("public http(s) destinations are allowed", () => {
    for (const url of [
      "https://example.com",
      "http://example.com/about",
      "https://example.com:8443/cv",
      "https://fixturelabs.example/about",
    ]) {
      expect(isLiteralDestinationAllowed(url)).toBe(true);
    }
  });

  test("loopback, private ranges, link-local and metadata addresses are refused", () => {
    for (const url of [
      "http://localhost/",
      "http://localhost:4173/api/health",
      "http://app.localhost/",
      "http://printer.local/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://127.0.0.1/",
      "http://127.1.2.3:8080/",
      "http://10.1.2.3/",
      "http://172.16.5.4/",
      "http://172.31.0.1/",
      "http://192.168.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      expect(isLiteralDestinationAllowed(url)).toBe(false);
    }
  });

  test("obfuscated numeric hosts and non-http schemes are refused", () => {
    for (const url of [
      "http://2130706433/", // 127.0.0.1 as a decimal
      "http://0x7f.0.0.1/", // 127.0.0.1 as hex
      "http://0177.0.0.1/", // 127.0.0.1 as octal
      "file:///etc/passwd",
      "ftp://example.com/",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isLiteralDestinationAllowed(url)).toBe(false);
    }
  });
});

describe("isAllowedDestination (resolution layer)", () => {
  const publicDns = async () => ["93.184.216.34"];

  test("a hostname that resolves to a public address is allowed", async () => {
    expect(await isAllowedDestination("https://example.com/about", { lookup: publicDns })).toBe(true);
  });

  test("a hostname that resolves to a private address is refused", async () => {
    for (const addr of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.10", "::1"]) {
      const lookup = async () => [addr];
      expect(await isAllowedDestination("https://attacker.example/", { lookup })).toBe(false);
    }
  });

  test("one private record among the answers is enough to refuse", async () => {
    const lookup = async () => ["93.184.216.34", "192.168.1.10"];
    expect(await isAllowedDestination("https://rebind.example/", { lookup })).toBe(false);
  });

  test("a resolver error is refused (fail closed)", async () => {
    // `fetch` resolves independently, so "my lookup failed" is not evidence
    // that the connection would fail — the policy must not assume it.
    const lookup = async (): Promise<string[]> => {
      throw new Error("EAI_AGAIN");
    };
    expect(await isAllowedDestination("https://transient-failure.example/", { lookup })).toBe(false);
  });

  test("an empty answer is refused (fail closed)", async () => {
    const lookup = async () => [] as string[];
    expect(await isAllowedDestination("https://empty.example/", { lookup })).toBe(false);
  });

  test("an expired hop deadline refuses the hop without resolving", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const lookup = async () => {
      calls++;
      return ["93.184.216.34"];
    };
    expect(
      await isAllowedDestination("https://example.com/", { lookup, signal: controller.signal }),
    ).toBe(false);
    expect(calls).toBe(0); // nothing to resolve: the hop is already out of time
  });

  test("a lookup that outlives the deadline loses the race and refuses", async () => {
    const controller = new AbortController();
    let resolveLookup: ((a: string[]) => void) | undefined;
    const lookup = () =>
      new Promise<string[]>((resolve) => {
        resolveLookup = resolve;
      });
    const verdict = isAllowedDestination("https://slow.example/", { lookup, signal: controller.signal });
    controller.abort(); // hop deadline expires while the resolver is still out
    expect(await verdict).toBe(false);
    resolveLookup?.(["93.184.216.34"]); // a late answer must not resurrect the hop
  });

  test("IP literals are never resolved", async () => {
    let calls = 0;
    const lookup = async () => {
      calls++;
      return ["10.0.0.1"];
    };
    expect(await isAllowedDestination("https://93.184.216.34/", { lookup })).toBe(true);
    expect(await isAllowedDestination("http://127.0.0.1/", { lookup })).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("followWebsite", () => {
  const publicDns = async () => ["93.184.216.34"];
  test("a root page that fills the text budget issues no sub-page requests", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      calls.push(String(input));
      const body = `a ${"b ".repeat(12_000)}<a href="/about">about</a><a href="/cv">cv</a>`;
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;

    const site = await followWebsite("https://example.com", { lookup: publicDns });
    expect(site).not.toBeNull();
    expect(calls).toEqual(["https://example.com"]);
  });

  test("a redirect to a private address is refused and never fetched", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      calls.push(String(input));
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:4173/api/health" } });
    }) as typeof fetch;

    const site = await followWebsite("https://example.com", { lookup: publicDns });
    expect(site).toBeNull();
    expect(calls).toEqual(["https://example.com"]); // the internal hop was never requested
  });

  test("an allowed redirect chain resolves and the internal boundary is re-checked per hop", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://example.com") {
        return new Response(null, { status: 301, headers: { location: "/home" } });
      }
      if (url === "http://10.0.0.1/home") {
        throw new Error("must never be requested");
      }
      return new Response("site home page with enough text to pass the minimum length check", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    const site = await followWebsite("https://example.com", { lookup: publicDns });
    expect(site?.url).toBe("https://example.com");
    expect(calls).toEqual(["https://example.com", "https://example.com/home"]);
  });

  test("sub-pages are fetched and concatenated while the budget allows", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://example.com") {
        return new Response(`<html><body>root page<a href="/about">about</a></body></html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(`<html><body>about page — write to me at a@b.example</body></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    const site = await followWebsite("https://example.com", { lookup: publicDns });
    expect(calls).toContain("https://example.com/about");
    expect(site?.text).toContain("about page");
    expect(site?.text).toContain("a@b.example");
  });

  test("a stalled resolver cannot outlive the hop deadline, and no request follows", async () => {
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched++;
      return new Response("<html><body>should never be requested</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;

    const lookup = () => new Promise<string[]>(() => {}); // never answers
    const started = Date.now();
    const site = await followWebsite("https://slow-resolver.example", { lookup, timeoutMs: 60 });
    expect(site).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fetched).toBe(0);
  });

  test("the timeout still covers the body: a stalled response cannot hang the worker", async () => {
    // Headers arrive, then the body never does. If the abort timer were cleared
    // at the headers (as it was before), this would hang until the test timeout.
    let cancelled = false;
    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start() {
          /* never enqueue, never close */
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;

    const started = Date.now();
    const site = await followWebsite("https://example.com", { lookup: publicDns, timeoutMs: 60 });
    expect(site).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(cancelled).toBe(true);
  });

  test("a loopback URL is refused before any request is made", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      calls.push(String(input));
      return new Response("should not happen", { status: 200, headers: { "content-type": "text/html" } });
    }) as typeof fetch;

    expect(await followWebsite("http://127.0.0.1:4173/", { lookup: publicDns })).toBeNull();
    expect(calls).toEqual([]);
  });
});
