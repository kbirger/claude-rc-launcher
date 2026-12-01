import { describe, expect, test } from "bun:test";
import type { HostConfig } from "../../src/config/parse";
import { HostError, createHostClient, secretAuthorizer } from "../../src/hosts/client";
import type { HostClient } from "../../src/hosts/client";
import { defined } from "../support";

const host: HostConfig = {
  id: "nas",
  name: "nas",
  url: "https://10.0.0.5:8443",
  ca: "PEM",
  serverName: "nas.internal",
  auth: { type: "secret", secret: "s" },
};
const mk = (fake: unknown) => createHostClient(host, secretAuthorizer("s"), { fetch: fake as typeof fetch });

/** The init that the client gives to fetch. */
interface FetchInit {
  headers: Record<string, string>;
  method: string;
  redirect: string;
  tls: unknown;
  signal: AbortSignal;
}

type DownloadOptions = Parameters<NonNullable<HostClient["download"]>>[1];

/** Calls `download` of a client that uses the fake fetch. */
const download = (fake: unknown, path: string, options?: DownloadOptions) =>
  defined(mk(fake).download?.(path, options));

const reason = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HostError) return error.reason;
  }

  return undefined;
};

describe("HostClient.download", () => {
  test("returns the body stream without reading it", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulls++;
          return new Promise(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    const harness = await download(
      () => Promise.resolve(new Response(body, { headers: { "content-length": "99" } })),
      "/api/x/download",
      { query: { path: "a b" } },
    );
    expect(harness.status).toBe(200);
    expect(harness.body).toBe(body);
    expect(pulls).toBe(0);
  });

  test("signs the GET, sends the query, tls options, manual redirect", async () => {
    const seen: { url: URL; init: FetchInit }[] = [];
    await download(
      (url: URL, init: FetchInit) => Promise.resolve((seen.push({ url, init }), new Response("x"))),
      "/p",
      { query: { path: "a b" } },
    );
    expect(seen[0].url.searchParams.get("path")).toBe("a b");
    expect(seen[0].init.headers.authorization).toBe("Bearer s");
    expect(seen[0].init.method).toBe("GET");
    expect(seen[0].init.redirect).toBe("manual");
    expect(seen[0].init.tls).toEqual({ ca: "PEM", serverName: "nas.internal" });
  });

  test("does not apply the 1 MB cap", async () => {
    const big = new Uint8Array(2 * 1024 * 1024);
    const harness = await download(
      () => Promise.resolve(new Response(big, { headers: { "content-length": String(big.length) } })),
      "/p",
    );
    expect(new Uint8Array(await new Response(harness.body).arrayBuffer()).length).toBe(big.length);
  });

  test("maps a certificate error to HostError", async () => {
    const helper = () => {
      return Promise.reject(
        Object.assign(new Error("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      );
    };

    expect(await reason(download(helper, "/p"))).toBe("certificate mismatch");
  });

  test("maps 401, redirect and refusal", async () => {
    expect(await reason(download(() => Promise.resolve(new Response("", { status: 401 })), "/p"))).toBe(
      "rejected our credentials",
    );
    expect(
      await reason(
        download(() => Promise.resolve(new Response("", { status: 302, headers: { location: "/x" } })), "/p"),
      ),
    ).toBe("bad response");
    expect(
      await reason(download(() => Promise.reject(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "/p")),
    ).toBe("unreachable");
  });

  test("passes the abort signal to fetch: aborting aborts the fetch", async () => {
    let fetchSignal: AbortSignal | undefined;
    const ctl = new AbortController();
    await download(
      (_url: URL, init: FetchInit) => Promise.resolve(((fetchSignal = init.signal), new Response("x"))),
      "/p",
      { signal: ctl.signal },
    );
    expect(defined(fetchSignal).aborted).toBe(false);
    ctl.abort();
    expect(defined(fetchSignal).aborted).toBe(true);
  });

  test("header timeout applies to headers only", async () => {
    const slow = (_url: URL, init: FetchInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(init.signal.reason as Error);
        });
      });
    expect(await reason(download(slow, "/p", { headerTimeoutMs: 20 }))).toBe("timeout");
    // after headers arrive, the timer is cleared: the stream outlives the timeout
    let fetchSignal: AbortSignal | undefined;
    const harness = await download(
      (_url: URL, init: FetchInit) => Promise.resolve(((fetchSignal = init.signal), new Response("x"))),
      "/p",
      { headerTimeoutMs: 20 },
    );
    await Bun.sleep(60);
    expect(defined(fetchSignal).aborted).toBe(false);
    expect(await new Response(harness.body).text()).toBe("x");
  });

  test("a response with no body gives body null", async () => {
    const harness = await download(() => Promise.resolve(new Response(null, { status: 404 })), "/p");
    expect(harness.status).toBe(404);
    expect(harness.body).toBeNull();
  });
});

describe("HostClient.download details", () => {
  test("asks for identity encoding", async () => {
    let init: FetchInit | undefined;
    await download((_url: URL, item: FetchInit) => Promise.resolve(((init = item), new Response("x"))), "/p");
    expect(defined(init).headers["accept-encoding"]).toBe("identity");
  });

  test("a fetch error after the caller aborted is thrown without a log line", async () => {
    const logs: unknown[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logs.push(args);

    try {
      const ctl = new AbortController();
      const helper = (_url: URL, init: FetchInit) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            reject(new DOMException("aborted", "AbortError"));
          };

          if (init.signal.aborted) abort();
          else init.signal.addEventListener("abort", abort);
        });
      const promise = download(helper, "/p", { signal: ctl.signal });
      ctl.abort();
      expect(await reason(promise)).toBe("timeout");
      expect(logs).toEqual([]);
      // Without an abort, a failure is still logged.
      await reason(download(() => Promise.reject(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "/p"));
      expect(logs.length).toBe(1);
    } finally {
      console.error = orig;
    }
  });

  test("signs exactly the path and query that is fetched, for an awkward path", async () => {
    for (const name of ["a b#?%&é.txt", "c++ +x.txt", "dir/ü&=;.md"]) {
      const signed: string[] = [];
      let fetched: URL | undefined;
      const auth = (req: { pathAndQuery: string }) => Promise.resolve((signed.push(req.pathAndQuery), "Bearer s"));
      const hostClient = createHostClient(host, auth, {
        fetch: ((parsedUrl: URL) =>
          Promise.resolve(((fetched = parsedUrl), new Response("x")))) as unknown as typeof fetch,
      });
      await defined(
        hostClient.download?.(`/api/instances/0123456789ab/sessions/11111111-2222-3333-4444-555555555555/download`, {
          query: { path: name },
        }),
      );
      expect(signed).toEqual([defined(fetched).pathname + defined(fetched).search]);
      expect(defined(fetched).searchParams.get("path")).toBe(name);
    }
  });
});
