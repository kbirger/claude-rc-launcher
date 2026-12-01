import { Hono } from "hono";
import type { Server } from "bun";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPOS_TIMEOUT_MS, UPDATE_TIMEOUT_MS } from "../src/hosts/api/forward";
import { ensureNodeCert } from "../src/hosts/tls";
import {
  BACKGROUND_IDLE_TIMEOUT_SECONDS,
  GITHUB_IDLE_TIMEOUT_SECONDS,
  SSH_APPROVE_IDLE_TIMEOUT_SECONDS,
  UPDATE_IDLE_TIMEOUT_SECONDS,
  withLongUpdates,
} from "../src/serve";

// Bun checks idle requests on a coarse tick (about 4 s), so with idleTimeout 1 a request silent for 9 s is surely closed.
// TLS, as on a node: Bun 1.4.4 does not time out a plain-HTTP POST that has a body, but it does over TLS.
const SLOW_MS = 9_000;
const app = new Hono();

for (const p of ["/api/update", "/api/hosts/nas/update", "/cli/api/hosts/local/update", "/api/instances"]) {
  app.post(p, async (c) => (await Bun.sleep(SLOW_MS), c.json({ ok: true })));
}

// An event stream that is silent for longer than the idle limit, then sends its last chunk.
for (const p of ["/api/events", "/cli/api/events", "/api/sessions/events", "/api/hosts/nas/events"]) {
  app.get(
    p,
    () =>
      new Response(
        new ReadableStream({
          async start(ctl) {
            await Bun.sleep(SLOW_MS);
            ctl.enqueue(new TextEncoder().encode("late\n"));
            ctl.close();
          },
        }),
      ),
  );
}

const cert = await ensureNodeCert({ dir: mkdtempSync(path.join(os.tmpdir(), "rc-serve-")), names: ["localhost"] });
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 1,
  tls: { cert: cert.certPem, key: cert.keyPem },
  fetch: withLongUpdates(app, 30),
});
afterAll(() => server.stop(true));
const post = (p: string) =>
  fetch(`https://localhost:${server.port}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    tls: { ca: cert.certPem },
  } as RequestInit).then(
    (r) => r.status,
    (e: Error) => e.message,
  );

describe("withLongUpdates", () => {
  test("the update limit covers the hub's wait for a node and stays within Bun's maximum", () => {
    expect(UPDATE_IDLE_TIMEOUT_SECONDS * 1000).toBeGreaterThan(UPDATE_TIMEOUT_MS);
    expect(UPDATE_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });

  test("a slow update request outlives the server idle limit; another slow request does not", async () => {
    const [node, hub, cli, other] = await Promise.all(
      ["/api/update", "/api/hosts/nas/update", "/cli/api/hosts/local/update", "/api/instances"].map(post),
    );
    expect([node, hub, cli]).toEqual([200, 200, 200]);
    expect(String(other)).toMatch(/ECONNRESET|closed/);
  }, 20_000);
});

describe("withLongUpdates: quiet event streams", () => {
  const get = (p: string) =>
    fetch(`https://localhost:${server.port}${p}`, { tls: { ca: cert.certPem } } as RequestInit).then(
      (r) => r.text(),
      (e: Error) => e.message,
    );
  test("a quiet stream on the node path, the CLI path and the sessions path outlives the idle limit; another GET does not", async () => {
    const [node, cli, sessions, other] = await Promise.all(
      ["/api/events", "/cli/api/events", "/api/sessions/events", "/api/hosts/nas/events"].map(get),
    );
    expect([node, cli, sessions]).toEqual(["late\n", "late\n", "late\n"]);
    expect(String(other)).toMatch(/ECONNRESET|closed|timed out/i);
  }, 20_000);
});

describe("withLongUpdates: GitHub routes", () => {
  const ID = "0123456789abcdef0123456789abcdef";
  const fetchApp = { fetch: () => new Response("ok") };

  const timeouts = async (method: string, p: string) => {
    const seen: [string, number][] = [];
    const server = { timeout: (req: Request, s: number) => void seen.push([new URL(req.url).pathname, s]) };
    await withLongUpdates(fetchApp, 190, 125)(new Request(`http://x${p}`, { method }), server as any);
    return seen;
  };

  test("the limit is above the repo-list wait and within Bun's maximum", () => {
    expect(GITHUB_IDLE_TIMEOUT_SECONDS * 1000).toBeGreaterThan(REPOS_TIMEOUT_MS);
    expect(GITHUB_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });

  test("repo list (GET) and login start (POST) get the limit on node and hub paths", async () => {
    for (const p of ["/api/github/repos", "/api/hosts/nas/github/repos", "/cli/api/hosts/nas/github/repos"])
      expect([p, await timeouts("GET", p)]).toEqual([p, [[p, 125]]]);
    for (const p of ["/api/github/login", "/api/hosts/nas/github/login", "/cli/api/hosts/local/github/login"])
      expect([p, await timeouts("POST", p)]).toEqual([p, [[p, 125]]]);
  });

  test("other methods and paths are left alone, and update keeps its limit", async () => {
    for (const [m, p] of [
      ["GET", `/api/github/login/${ID}`],
      ["GET", `/api/hosts/nas/github/login/${ID}`],
      ["POST", "/api/github/repos"],
      ["GET", "/api/github/login"],
      ["POST", "/api/clone"],
      ["GET", `/api/clone/${ID}`],
      ["POST", "/api/hosts/nas/clone"],
      ["GET", "/api/github/repos/x"],
      ["GET", "/api/hosts/a/b/github/repos"],
      ["GET", "/other/api/github/repos"],
    ])
      expect([m, p, await timeouts(m, p)]).toEqual([m, p, []]);
    expect(await timeouts("POST", "/api/hosts/nas/update")).toEqual([["/api/hosts/nas/update", 190]]);
  });
});

describe("withLongUpdates: event stream", () => {
  const timeouts = async (method: string, p: string) => {
    const seen: [string, number][] = [];
    const server = { timeout: (req: Request, s: number) => void seen.push([new URL(req.url).pathname, s]) };
    await withLongUpdates(
      { fetch: () => new Response("ok") },
      190,
      125,
    )(new Request(`http://x${p}`, { method }), server as any);
    return seen;
  };

  test("GET /api/events and /cli/api/events turn the idle timeout off; other GET paths keep it", async () => {
    expect(await timeouts("GET", "/api/events")).toEqual([["/api/events", 0]]);
    expect(await timeouts("GET", "/cli/api/events")).toEqual([["/cli/api/events", 0]]);
    for (const p of ["/api/hosts", "/api/updates", "/api/hosts/nas/events", "/cli/api/events/x", "/x/cli/api/events"])
      expect([p, await timeouts("GET", p)]).toEqual([p, []]);
    expect(await timeouts("POST", "/api/events")).toEqual([]);
  });

  test("GET /api/sessions/events turns the idle timeout off; other methods and paths keep it", async () => {
    expect(await timeouts("GET", "/api/sessions/events")).toEqual([["/api/sessions/events", 0]]);
    for (const p of [
      "/api/sessions",
      "/api/sessions/events/x",
      "/api/hosts/nas/sessions/events",
      "/x/api/sessions/events",
    ])
      expect([p, await timeouts("GET", p)]).toEqual([p, []]);
    for (const m of ["POST", "PATCH", "DELETE"])
      expect([m, await timeouts(m, "/api/sessions/events")]).toEqual([m, []]);
  });
});

describe("withLongUpdates: instance settings routes", () => {
  const ID = "0123456789ab";

  const timeouts = async (method: string, p: string) => {
    const seen: [string, number][] = [];
    const server = { timeout: (req: Request, s: number) => void seen.push([new URL(req.url).pathname, s]) };
    await withLongUpdates(
      { fetch: () => new Response("ok") },
      190,
      125,
    )(new Request(`http://x${p}`, { method }), server as any);
    return seen;
  };

  test("PATCH and restart of an instance get the update limit on node and hub paths", async () => {
    for (const p of [`/api/instances/${ID}`, `/api/hosts/nas/instances/${ID}`, `/cli/api/hosts/nas/instances/${ID}`])
      expect([p, await timeouts("PATCH", p)]).toEqual([p, [[p, 190]]]);
    for (const p of [
      `/api/instances/${ID}/restart`,
      `/api/hosts/nas/instances/${ID}/restart`,
      `/cli/api/hosts/local/instances/${ID}/restart`,
    ])
      expect([p, await timeouts("POST", p)]).toEqual([p, [[p, 190]]]);
  });

  test("other methods, paths and ids are left alone", async () => {
    for (const [m, p] of [
      ["GET", `/api/instances/${ID}`],
      ["POST", `/api/instances/${ID}`],
      ["DELETE", `/api/instances/${ID}`],
      ["GET", `/api/instances/${ID}/restart`],
      ["PATCH", `/api/instances/${ID}/restart`],
      ["GET", `/api/instances/${ID}/logs`],
      ["POST", `/api/instances/${ID}/pause`],
      ["PATCH", `/api/instances/${ID}/logs`],
      ["PATCH", "/api/instances/zz"],
      ["PATCH", "/api/instances/0123456789abc"],
      ["POST", "/api/instances/ABCDEF012345/restart"],
      ["POST", "/api/instances/zz/restart"],
      ["PATCH", `/api/hosts/a/b/instances/${ID}`],
      ["PATCH", `/other/api/instances/${ID}`],
    ])
      expect([m, p, await timeouts(m, p)]).toEqual([m, p, []]);
  });
});

describe("withLongUpdates: the approve of an SSH grant", () => {
  const timeouts = async (method: string, p: string) => {
    const seen: [string, number][] = [];
    const server = { timeout: (req: Request, s: number) => void seen.push([new URL(req.url).pathname, s]) };
    await withLongUpdates(
      { fetch: () => new Response("ok") },
      190,
      125,
    )(new Request(`http://x${p}`, { method }), server as any);
    return seen;
  };

  test("POST approve gets the long limit for a maintenance run, on the browser and the CLI path", async () => {
    for (const p of ["/api/ssh/grants/g1/approve", "/cli/api/ssh/grants/abc-1/approve"])
      expect([p, await timeouts("POST", p)]).toEqual([p, [[p, SSH_APPROVE_IDLE_TIMEOUT_SECONDS]]]);
    expect(SSH_APPROVE_IDLE_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(90);
    expect(SSH_APPROVE_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });

  test("other methods and paths are left alone", async () => {
    for (const [m, p] of [
      ["GET", "/api/ssh/grants/g1/approve"],
      ["POST", "/api/ssh/grants/g1/deny"],
      ["POST", "/api/ssh/grants/a/b/approve"],
      ["POST", "/x/api/ssh/grants/g1/approve"],
    ])
      expect([m, p, await timeouts(m, p)]).toEqual([m, p, []]);
  });
});

describe("withLongUpdates: background route", () => {
  const ID = "0123456789ab";
  const SID = "11111111-2222-3333-4444-555555555555";

  const timeouts = async (method: string, path: string) => {
    const seen: [string, number][] = [];

    const server = {
      timeout: (req: Request, seconds: number) => {
        seen.push([new URL(req.url).pathname, seconds]);
      },
    } as unknown as Server<undefined>;

    const fetch = withLongUpdates({ fetch: () => new Response("ok") }, 190, 125);
    await fetch(new Request(`http://x${path}`, { method }), server);
    return seen;
  };

  test("the limit is above the hub's 150 s wait and within Bun's maximum", () => {
    expect(BACKGROUND_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(150);
    expect(BACKGROUND_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });

  test("POST gets the limit on the hub paths and the node path", async () => {
    for (const path of [
      `/api/hosts/nas/instances/${ID}/sessions/${SID}/background`,
      `/cli/api/hosts/nas/instances/${ID}/sessions/${SID}/background`,
      `/api/instances/${ID}/sessions/${SID}/background`,
    ])
      expect([path, await timeouts("POST", path)]).toEqual([path, [[path, BACKGROUND_IDLE_TIMEOUT_SECONDS]]]);
  });

  test("POST on a stop path gets the long limit, other methods and leaves do not", async () => {
    expect(BACKGROUND_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(60);

    for (const path of [
      `/api/hosts/nas/instances/${ID}/sessions/${SID}/stop`,
      `/cli/api/hosts/nas/instances/${ID}/sessions/${SID}/stop`,
      `/api/instances/${ID}/sessions/${SID}/stop`,
    ])
      expect([path, await timeouts("POST", path)]).toEqual([path, [[path, BACKGROUND_IDLE_TIMEOUT_SECONDS]]]);

    for (const [method, path] of [
      ["GET", `/api/instances/${ID}/sessions/${SID}/stop`],
      ["POST", `/api/instances/${ID}/sessions/${SID}/stopped`],
      ["POST", `/api/instances/${ID}/sessions/nope/stop`],
    ] as const)
      expect([method, path, await timeouts(method, path)]).toEqual([method, path, []]);
  });

  test("other methods, paths and ids are left alone", async () => {
    for (const [method, path] of [
      ["GET", `/api/instances/${ID}/sessions/${SID}/background`],
      ["PATCH", `/api/instances/${ID}/sessions/${SID}/background`],
      ["POST", `/api/instances/${ID}/sessions/${SID}/blocked`],
      ["POST", `/api/instances/${ID}/sessions/nope/background`],
      ["POST", `/api/instances/zz/sessions/${SID}/background`],
      ["POST", `/api/hosts/a/b/instances/${ID}/sessions/${SID}/background`],
    ] as const)
      expect([method, path, await timeouts(method, path)]).toEqual([method, path, []]);
  });
});
