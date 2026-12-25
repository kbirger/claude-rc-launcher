import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateSecret, nodeAuth } from "../../../src/auth/node";
import type { Config, HostConfig } from "../../../src/config/parse";
import { forwardingRouter } from "../../../src/dependency-injection/forwarding";
import { HostError, MAX_BODY_BYTES, createHostClient, secretAuthorizer } from "../../../src/hosts/client";
import type { HostClient } from "../../../src/hosts/client";
import { HostRegistry } from "../../../src/hosts/HostRegistry";
import { ensureNodeCert } from "../../../src/hosts/tls";
import type { Cloner } from "../../../src/instances/cloner";
import type { Instances } from "../../../src/instances/types";
import { HttpError } from "../../../src/shared/HttpError";
import { VERSION } from "../../../src/shared/version";
import type { UpdateReport } from "../../../src/updates/updater";
import { UpdateRecord } from "../../../src/updates/UpdateRecord";
import { testHubBus } from "../../hubbus";
import { defined } from "../../support";
import { testNodeApp, testHubApp } from "../../wiring";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

const ID = "0123456789ab";
const inst = { id: ID, path: "/srv/p", name: "n", state: "active", startedAt: null };
/** The body of a start request, as the fake node sees it. */
interface StartInput {
  path: string;
  name?: string;
  user?: string;
  addTrust?: boolean;
}

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "rc-hosts-"));

const userAuth = {
  middleware: (async (context, next) => {
    context.set("user" as never, { sub: "u1", name: "Ann", username: "kir", role: "admin" } as never);
    await next();
  }) as MiddlewareHandler,
};
const JSON_H = { "content-type": "application/json" };

const localSvc = {
  list: () => Promise.resolve([{ ...inst, name: "local-one" }]),
  start: (input: object) => Promise.resolve({ ...inst, ...input }),
  stop: () => Promise.resolve(),
  trustFilter: () => Promise.resolve(() => false),
  logs: () => Promise.resolve("local log"),
} as unknown as Instances;

interface NodeFixture {
  host: HostConfig;
  client: HostClient;
  secret: string;
  seen: Headers[];
  starts: StartInput[];
  updates: (string | undefined)[];
  stop(): void;
  delayNodeMs: { value: number };
}

const restarting: UpdateReport = {
  status: "restarting",
  from: "1.0.0",
  to: "1.1.0",
  clients: [{ path: "/usr/local/bin/claude-rc", status: "updated", from: "1.0.0", to: "1.1.0" }],
};

/** A fake updater that records each release it is asked for. */
const fakeUpdater = (report: UpdateReport = restarting) => {
  const updates: (string | undefined)[] = [];
  return { updates, update: { run: (release?: string) => (updates.push(release), Promise.resolve(report)) } };
};

const stops: (() => void)[] = [];
afterAll(() => {
  stops.forEach((stop) => {
    stop();
  });
});

async function startNode(
  id: string,
  over: { secret?: string; cloner?: Cloner; clientVersions?: () => Promise<{ path: string; version?: string }[]> } = {},
): Promise<NodeFixture> {
  const root = realpathSync(tmp());
  const sec = generateSecret();
  const cert = await ensureNodeCert({ dir: tmp(), names: ["localhost"] });
  const starts: StartInput[] = [];
  const svc = {
    list: () => Promise.resolve([{ ...inst, name: `${id}-one` }]),
    start: (input: StartInput) => {
      starts.push(input);
      if (input.path === "/srv/dup") return Promise.reject(new HttpError(409, "already running", { instance: inst }));
      return Promise.resolve({ ...inst, ...input });
    },
    stop: () => Promise.resolve(),
    trustFilter: () => Promise.resolve(() => false),
    logs: (_id: string, lines: number) => Promise.resolve(`${id} log ${lines}`),
  } as unknown as Instances;
  const up = fakeUpdater();
  const app = testNodeApp({
    sshUsable,
    cfg: { name: id, roots: [root] } as unknown as Config,
    instances: svc,
    auth: nodeAuth({ hubKeys: [], selfFingerprint: "sha256:test", secretHashes: [sec.sha256] }),
    update: up.update,
    ...(over.cloner ? { cloner: over.cloner } : {}),
    ...(over.clientVersions ? { clientVersions: over.clientVersions } : {}),
  });
  const seen: Headers[] = [];
  const delayNodeMs = { value: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: cert.certPem, key: cert.keyPem },
    async fetch(req) {
      seen.push(req.headers);
      if (delayNodeMs.value) await Bun.sleep(delayNodeMs.value);
      return app.fetch(req);
    },
  });

  const stop = () => {
    void server.stop(true);
  };

  stops.push(stop);
  const secret = over.secret ?? sec.secret;
  const host: HostConfig = {
    id,
    name: id.toUpperCase(),
    url: `https://localhost:${server.port}`,
    ca: cert.certPem,
    auth: { type: "secret", secret },
  };
  return {
    host,
    client: createHostClient(host, secretAuthorizer(secret)),
    secret,
    seen,
    starts,
    updates: up.updates,
    stop,
    delayNodeMs,
  };
}

function hub(
  hosts: HostConfig[],
  clients: Map<string, HostClient>,
  options: {
    probeTimeoutMs?: number;
    requestTimeoutMs?: number;
    clientVersions?: () => Promise<{ path: string; version?: string }[]>;
    update?: { run(release?: string): Promise<UpdateReport> };
    updates?: UpdateRecord;
    presence?: Parameters<typeof testHubApp>[0]["presence"];
    bus?: Parameters<typeof testHubApp>[0]["bus"];
    stopSignal?: AbortSignal;
  } = {},
) {
  const cfg = { name: "box", hosts, roots: ["/srv"], publicUrl: "https://rc.example.com" } as unknown as Config;
  return testHubApp({ sshUsable, cfg, instances: localSvc, userAuth, hostClients: clients, ...options });
}

type App = ReturnType<typeof testHubApp>;

const get = async (app: App, route: string, headers: Record<string, string> = {}) =>
  await app.request(route, { headers });

/** One row of the host list. The tests read single fields. */
interface HostRow {
  id: string;
  source?: string;
  platform?: string;
  definition?: unknown;
  noClient?: boolean;
  clientVersion?: string;
  [key: string]: unknown;
}

/** The host list of the app, with the rows typed. */
const hostList = async (app: App) => (await (await get(app, "/api/hosts")).json()) as HostRow[];

/** The row of one host. */
const rowOf = (list: HostRow[], id: string) => defined(list.find((row) => row.id === id));

let logged: string[] = [];
const realLog = console.log;
const realErr = console.error;
beforeEach(() => {
  logged = [];
  console.log = (...parts: unknown[]) => void logged.push(parts.join(" "));

  console.error = () => {};
});
afterEach(() => {
  console.log = realLog;
  console.error = realErr;
});

const noStream = {
  stream: () => Promise.reject(new Error("stream not used in this test")),
};

describe("host list client versions", () => {
  test("a node's clientVersion is the oldest of its copies, and none without copies", async () => {
    const nas = await startNode("nas", {
      clientVersions: () =>
        Promise.resolve([
          { path: "/a", version: "0.8.2" },
          { path: "/b", version: "0.8.0" },
        ]),
    });
    const pi = await startNode("pi");
    const app = hub(
      [nas.host, pi.host],
      new Map([
        ["nas", nas.client],
        ["pi", pi.client],
      ]),
    );
    const list = await hostList(app);
    expect(rowOf(list, "nas").clientVersion).toBe("0.8.0");
    expect("clientVersion" in rowOf(list, "pi")).toBe(false);
  });
  test("a node that answers without a clients field has no clientVersion", async () => {
    const fake: HostClient = {
      call: () => Promise.resolve({ status: 200, body: { ok: true, name: "x", version: VERSION } }),
    } as unknown as HostClient;
    const host: HostConfig = {
      id: "old",
      name: "OLD",
      url: "https://localhost:1",
      auth: { type: "secret", secret: "s" },
    } as HostConfig;
    const app = hub([host], new Map([["old", fake]]));
    const list = await hostList(app);
    expect("clientVersion" in rowOf(list, "old")).toBe(false);
  });
  test("noClient is set exactly when /node answers an empty clients list", async () => {
    const body = (extra: object) =>
      ({
        call: () => Promise.resolve({ status: 200, body: { ok: true, name: "x", version: VERSION, ...extra } }),
      }) as unknown as HostClient;
    const mkHost = (id: string) =>
      ({ id, name: id, url: "https://localhost:1", auth: { type: "secret", secret: "s" } }) as HostConfig;
    const clients = new Map<string, HostClient>([
      ["empty", body({ clients: [] })],
      ["missing", body({})],
      ["notarray", body({ clients: "x" })],
      ["noversion", body({ clients: [{ path: "/a" }] })],
    ]);
    const list = await hostList(hub([...clients.keys()].map(mkHost), clients));
    const has = (id: string) => "noClient" in rowOf(list, id);
    expect(rowOf(list, "empty").noClient).toBe(true);
    expect([has("missing"), has("notarray"), has("noversion")]).toEqual([false, false, false]);
  });
  test("local follows the same noClient rule", async () => {
    const none = await hostList(hub([], new Map()));
    expect(none[0].noClient).toBe(true);
    const some = await hostList(hub([], new Map(), { clientVersions: () => Promise.resolve([{ path: "/a" }]) }));
    expect("noClient" in some[0]).toBe(false);
  });
  test("local gets its clientVersion from the local /node", async () => {
    const app = hub([], new Map(), {
      clientVersions: () => Promise.resolve([{ path: "/a", version: "0.9.0" }, { path: "/b" }]),
    });
    expect((await hostList(app))[0]).toEqual({
      id: "local",
      name: "box",
      status: "ok",
      version: VERSION,
      clientVersion: "0.9.0",
      platform: process.platform,
      stale: false,
      sessions: false,
    });
  });
});

describe("host list", () => {
  test("lists local first then remotes, all ok", async () => {
    const primary = await startNode("nas");
    const secondary = await startNode("pi");
    const app = hub(
      [primary.host, secondary.host],
      new Map([
        ["nas", primary.client],
        ["pi", secondary.client],
      ]),
    );
    const response = await get(app, "/api/hosts");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: "local",
        name: "box",
        status: "ok",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: false,
      },
      {
        id: "nas",
        name: "NAS",
        status: "ok",
        source: "config",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: true,
      },
      {
        id: "pi",
        name: "PI",
        status: "ok",
        source: "config",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: true,
      },
    ]);
  });

  test("one remote down never fails the list or stalls it past the probe timeout", async () => {
    const good = await startNode("nas");
    const dead = await startNode("pi");
    const slow = await startNode("slow");
    dead.stop();
    slow.delayNodeMs.value = 5_000;
    const app = hub(
      [good.host, dead.host, slow.host],
      new Map([
        ["nas", good.client],
        ["pi", dead.client],
        ["slow", slow.client],
      ]),
      { probeTimeoutMs: 300 },
    );
    const t0 = Date.now();
    const response = await get(app, "/api/hosts");
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: "local",
        name: "box",
        status: "ok",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: false,
      },
      {
        id: "nas",
        name: "NAS",
        status: "ok",
        source: "config",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: true,
      },
      { id: "pi", name: "PI", status: "offline", error: "unreachable", source: "config", stale: false, sessions: true },
      { id: "slow", name: "SLOW", status: "offline", error: "timeout", source: "config", stale: false, sessions: true },
    ]);
  });

  test("credential and certificate problems are status error with the reason only", async () => {
    const primary = await startNode("nas", { secret: generateSecret().secret });
    const secondary = await startNode("pi");
    const other = await startNode("other");
    const wrongPin = createHostClient({ ...secondary.host, ca: other.host.ca }, secretAuthorizer(secondary.secret));
    const app = hub(
      [primary.host, secondary.host],
      new Map([
        ["nas", primary.client],
        ["pi", wrongPin],
      ]),
    );
    expect(await (await get(app, "/api/hosts")).json()).toEqual([
      {
        id: "local",
        name: "box",
        status: "ok",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: false,
      },
      {
        id: "nas",
        name: "NAS",
        status: "error",
        error: "rejected our credentials",
        source: "config",
        stale: false,
        sessions: true,
      },
      {
        id: "pi",
        name: "PI",
        status: "error",
        error: "certificate mismatch",
        source: "config",
        stale: false,
        sessions: true,
      },
    ]);
  });
});

describe("live host registry", () => {
  test("GET /api/hosts shows source and reflects a host added after the app started", async () => {
    const primary = await startNode("nas");
    const secondary = await startNode("pi");
    const registry = await HostRegistry.load({
      stateDir: tmp(),
      hosts: [primary.host],
      clients: new Map([["nas", primary.client]]),
      makeClient: () => secondary.client,
    });
    const cfg = {
      name: "box",
      hosts: [primary.host],
      roots: ["/srv"],
      publicUrl: "https://rc.example.com",
    } as unknown as Config;
    const app = testHubApp({ sshUsable, cfg, instances: localSvc, userAuth, hosts: registry });
    expect((await hostList(app)).map((host) => [host.id, host.source])).toEqual([
      ["local", undefined],
      ["nas", "config"],
    ]);
    expect((await get(app, "/api/hosts/pi/instances")).status).toBe(404);
    await registry.add(secondary.host);
    expect((await hostList(app)).map((host) => [host.id, host.source])).toEqual([
      ["local", undefined],
      ["nas", "config"],
      ["pi", "managed"],
    ]);
    expect(await (await get(app, "/api/hosts/pi/instances")).json()).toEqual([{ ...inst, name: "pi-one" }]);
    await registry.remove("pi");
    expect((await get(app, "/api/hosts/pi/instances")).status).toBe(404);
  });
});

describe("forwarding to a real node", () => {
  test("GET instances returns the node's list; local still works", async () => {
    const primary = await startNode("nas");
    const app = hub([primary.host], new Map([["nas", primary.client]]));
    expect(await (await get(app, "/api/hosts/nas/instances")).json()).toEqual([{ ...inst, name: "nas-one" }]);
    expect(await (await get(app, "/api/hosts/local/instances")).json()).toEqual([{ ...inst, name: "local-one" }]);
  });

  test("POST start returns the node's 201; node 409 body and 403 path errors pass through", async () => {
    const primary = await startNode("nas");
    const app = hub([primary.host], new Map([["nas", primary.client]]));
    const ok = await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/srv/p", name: "x" }),
    });
    expect(ok.status).toBe(201);
    expect(primary.starts).toEqual([{ path: "/srv/p", name: "x" }]);
    const dup = await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/srv/dup" }),
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "already running", instance: inst });
    const outside = realpathSync(tmp());
    const fs = await get(app, `/api/hosts/nas/fs?path=${encodeURIComponent(outside)}`);
    expect(fs.status).toBe(403);
  });

  test("DELETE and logs are forwarded; lines is passed through", async () => {
    const primary = await startNode("nas");
    const app = hub([primary.host], new Map([["nas", primary.client]]));
    expect((await app.request(`/api/hosts/nas/instances/${ID}`, { method: "DELETE", headers: JSON_H })).status).toBe(
      204,
    );
    expect(await (await get(app, `/api/hosts/nas/instances/${ID}/logs?lines=7`)).json()).toEqual({ log: "nas log 7" });
  });

  test("the node sees the hub's credential and none of the browser's headers", async () => {
    const primary = await startNode("nas");
    const app = hub([primary.host], new Map([["nas", primary.client]]));
    await app.request("/api/hosts/nas/instances", {
      headers: {
        cookie: "session=abc",
        origin: "https://rc.example.com",
        "x-forwarded-for": "9.9.9.9",
        "x-forwarded-host": "evil",
        authorization: "Bearer browser-token",
        "x-authentik-jwt": "jwt",
      },
    });
    const headers = defined(primary.seen.at(-1));
    expect(headers.get("authorization")).toBe(`Bearer ${primary.secret}`);
    for (const name of ["cookie", "origin", "x-forwarded-for", "x-forwarded-host", "x-authentik-jwt"])
      expect(headers.get(name)).toBeNull();
  });

  test("wrong pinned cert -> 502 with the exact message and no raw error text", async () => {
    const primary = await startNode("nas");
    const other = await startNode("other");
    const bad = createHostClient({ ...primary.host, ca: other.host.ca }, secretAuthorizer(primary.secret));
    const app = hub([primary.host], new Map([["nas", bad]]));
    const response = await get(app, "/api/hosts/nas/instances");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "host nas: certificate mismatch", host: "nas" });
    expect(primary.seen.length).toBe(0);
  });

  test("slow node -> 502 timeout", async () => {
    const primary = await startNode("nas");
    primary.delayNodeMs.value = 2_000;
    const app = hub([primary.host], new Map([["nas", primary.client]]), { requestTimeoutMs: 150 });
    const response = await get(app, "/api/hosts/nas/instances");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "host nas: timeout", host: "nas" });
  });
});

describe("what is and is not forwarded", () => {
  function fake() {
    const calls: [string, string, Record<string, string> | undefined, unknown][] = [];
    const client: HostClient = {
      ...noStream,
      call: (method, path, options) => {
        calls.push([method, path, options?.query, options?.json]);
        return Promise.resolve({ status: 200, body: { ok: true } });
      },
    };
    return { calls, client };
  }

  const hostCfg = (id: string): HostConfig => ({
    id,
    name: id,
    url: "https://x",
    ca: "pem",
    auth: { type: "secret", secret: "s" },
  });

  test("only path and lines query params are forwarded", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    await get(app, "/api/hosts/nas/fs?path=%2Fsrv&evil=1&token=x");
    await get(app, `/api/hosts/nas/instances/${ID}/logs?lines=5&evil=1`);
    expect(rec.calls[0].slice(0, 3)).toEqual(["GET", "/api/fs", { path: "/srv" }]);
    expect(rec.calls[1].slice(0, 3)).toEqual(["GET", `/api/instances/${ID}/logs`, { lines: "5" }]);
  });

  test("bodies are parsed and re-serialized to the known fields only", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p", name: "n", extra: "x" }),
    });
    await app.request("/api/hosts/nas/fs/mkdir", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ parent: "/p", name: "d", extra: 1 }),
    });
    expect(rec.calls[0][3]).toEqual({ path: "/p", name: "n" });
    expect(rec.calls[1][3]).toEqual({ parent: "/p", name: "d" });
  });

  test("mkdir forwards a valid user exactly and refuses a bad one", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    const response = await app.request("/api/hosts/nas/fs/mkdir", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ parent: "/p", name: "d", user: "alice", extra: 1 }),
    });
    expect(rec.calls[0].slice(0, 2)).toEqual(["POST", "/api/fs/mkdir"]);
    expect(rec.calls[0][3]).toEqual({ parent: "/p", name: "d", user: "alice" });
    expect(response.status).not.toBe(400);

    for (const [user, msg] of [
      [5, "user must be a string"],
      ["", "user must not be empty"],
    ] as const) {
      const bad = await app.request("/api/hosts/nas/fs/mkdir", {
        method: "POST",
        headers: JSON_H,
        body: JSON.stringify({ parent: "/p", name: "d", user }),
      });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe(msg);
    }

    expect(rec.calls.length).toBe(1);
  });

  test("invalid bodies are 400 and nothing is forwarded", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));

    for (const body of ["null", "[]", "{}", '{"path":5}', "{bad"]) {
      const response = await app.request("/api/hosts/nas/instances", { method: "POST", headers: JSON_H, body });
      expect(response.status).toBe(400);
    }

    expect((await app.request("/api/hosts/nas/fs/mkdir", { method: "POST", headers: JSON_H, body: "{}" })).status).toBe(
      400,
    );
    expect(rec.calls.length).toBe(0);
  });

  test("path tricks and bad ids reach nothing", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    const paths = [
      "/api/hosts/nas/instances/..%2f",
      "/api/hosts/nas/instances/%2e%2e%2fnode",
      `/api/hosts/nas/instances/${ID}%2f..%2f..%2fnode/logs`,
      "/api/hosts/nas/instances/abc",
      "/api/hosts/nas/instances/ZZZZZZZZZZZZ/logs",
      "/api/hosts/NAS/instances",
      "/api/hosts/n%61s%2f..%2fx/instances",
      "/api/hosts/..%2fnas/instances",
      "/api/hosts/nas%2finstances",
      "/api/hosts/unknown/instances",
      "/api/hosts/nas/node/extra",
      "/api/hosts/nas/update",
      "/api/hosts/nas/instances/abc123abc123/other",
      `/api/hosts/nas/instances/${ID}/logs/extra`,
      "/api/hosts/nas/fs/other",
    ];

    for (const route of paths) {
      const response = await get(app, route);
      expect([400, 404]).toContain(response.status);
    }

    expect(rec.calls.length).toBe(0);
  });

  test("lines must be an integer", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    expect((await get(app, `/api/hosts/nas/instances/${ID}/logs?lines=x`)).status).toBe(400);
    expect(rec.calls.length).toBe(0);
  });

  test("forwards GET /users", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    const response = await get(app, "/api/hosts/nas/users?evil=1");
    expect(response.status).toBe(200);
    expect(rec.calls[0].slice(0, 3)).toEqual(["GET", "/api/users", undefined]);
  });

  test("forwards user in the fs query", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    await get(app, "/api/hosts/nas/fs?path=%2Fsrv&user=alice&evil=1");
    await get(app, "/api/hosts/nas/fs?user=bob");
    expect(rec.calls[0].slice(0, 3)).toEqual(["GET", "/api/fs", { path: "/srv", user: "alice" }]);
    expect(rec.calls[1].slice(0, 3)).toEqual(["GET", "/api/fs", { user: "bob" }]);
    const response = await get(app, "/api/hosts/nas/fs?path=%2Fsrv&user=");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "user must not be empty" });
    expect(rec.calls.length).toBe(2);
  });

  test("forwards user and addTrust in the start body, and nothing else", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));
    await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p", name: "n", user: "alice", addTrust: true, extra: "x" }),
    });
    await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p", addTrust: false }),
    });
    expect(rec.calls[0][3]).toEqual({ path: "/p", name: "n", user: "alice", addTrust: true });
    expect(rec.calls[1][3]).toEqual({ path: "/p", addTrust: false });
  });

  test("rejects a non-string user and a non-boolean addTrust with 400", async () => {
    const rec = fake();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));

    const post = async (body: unknown) => {
      const response = await app.request("/api/hosts/nas/instances", {
        method: "POST",
        headers: JSON_H,
        body: JSON.stringify(body),
      });
      return [response.status, ((await response.json()) as { error: string }).error];
    };

    expect(await post({ path: "/p", user: 5 })).toEqual([400, "user must be a string"]);
    expect(await post({ path: "/p", user: "" })).toEqual([400, "user must not be empty"]);
    expect(await post({ path: "/p", addTrust: "yes" })).toEqual([400, "addTrust must be a boolean"]);
    expect(rec.calls.length).toBe(0);
  });

  test("passes a node 428 body and status through", async () => {
    const body = { error: "untrusted", code: "untrusted", user: "alice", path: "/p" };
    const client: HostClient = { ...noStream, call: () => Promise.resolve({ status: 428, body }) };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p", user: "alice" }),
    });
    expect(response.status).toBe(428);
    expect(await response.json()).toEqual(body);
  });

  test("a node 404 on /users reaches the client as 404", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.resolve({ status: 404, body: { error: "not found" } }),
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await get(app, "/api/hosts/nas/users");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not found" });
  });

  test("`local` can never be a remote", async () => {
    const rec = fake();
    const app = hub([], new Map([["local", rec.client]]));
    expect((await get(app, "/api/hosts/local/instances")).status).toBe(200);
    expect(rec.calls.length).toBe(0);
    expect((await get(app, "/api/hosts")).status).toBe(200);
  });

  test("a HostError from a client is a 502 naming only the reason", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.reject(new HostError("nas", "rejected our credentials")),
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await get(app, "/api/hosts/nas/instances");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "host nas: rejected our credentials", host: "nas" });
  });
});

describe("audit", () => {
  test("state-changing requests log user, host, method, path and status; GETs do not", async () => {
    const created = { ...noStream, call: () => Promise.resolve({ status: 201, body: { ok: true } }) } as HostClient;
    const app = hub(
      [{ id: "nas", name: "nas", url: "https://x", ca: "p", auth: { type: "secret", secret: "s" } }],
      new Map([["nas", created]]),
    );
    await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p" }),
    });
    await get(app, "/api/hosts/nas/instances");
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([
      "audit user=kir role=admin host=nas POST /api/hosts/nas/instances 201",
    ]);
  });
  test("a rule edit on the local host has one node line with the hub user and the rule", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "hub-local-"));
    const cfg = { name: "box", hosts: [], roots: ["/srv"], publicUrl: "https://rc.example.com" } as unknown as Config;
    const instances = {
      ...localSvc,
      claudeHome: () =>
        Promise.resolve({
          path: "/srv/p",
          home,
          identity: { home, path: "/usr/bin", uid: process.getuid?.(), gid: process.getgid?.() },
        }),
    };
    const app = testHubApp({ sshUsable, cfg, instances, userAuth, hostClients: new Map() });
    const response = await app.request(`/api/hosts/local/instances/${ID}/permissions/rules`, {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ scope: "user", list: "allow", rule: "Bash(git *)", expectedHash: null }),
    });
    expect(response.status).toBe(200);
    expect(logged.filter((line) => line.includes("rule="))).toEqual([
      `audit caller=kir instance=${ID} scope=user action=add list=allow rule="Bash(git *)" status=200 nudge=off`,
    ]);
  });
  test("local writes are audited with host=local", async () => {
    const app = hub([], new Map());
    await app.request("/api/hosts/local/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/srv/p" }),
    });
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([
      "audit user=kir role=admin host=local POST /api/hosts/local/instances 201",
    ]);
  });
});

describe("local and remote hosts validate request bodies the same way", () => {
  const post = async (app: App, route: string, body: string) =>
    await app.request(route, { method: "POST", headers: JSON_H, body });
  const outcome = async (response: Response) => ({ status: response.status, body: (await response.json()) as unknown });
  const bad = (value: unknown) => JSON.stringify(value);

  test("POST /instances gives the same answer for every bad body", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]));
    const bodies = [
      "{not json",
      bad([]),
      bad("x"),
      bad({}),
      bad({ path: "" }),
      bad({ path: "/srv/p", name: 5 }),
      bad({ path: "/srv/p", user: 5 }),
      bad({ path: "/srv/p", user: "" }),
      bad({ path: "/srv/p", addTrust: "yes" }),
    ];

    for (const body of bodies) {
      const local = await outcome(await post(app, "/api/hosts/local/instances", body));
      const remote = await outcome(await post(app, "/api/hosts/nas/instances", body));
      expect([body, local.status]).toEqual([body, 400]);
      expect([body, remote]).toEqual([body, local]);
    }

    expect(node.starts).toHaveLength(0);
  });

  test("POST /fs/mkdir gives the same answer for every bad body", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]));
    const bodies = [
      "{not json",
      bad([]),
      bad({}),
      bad({ parent: "/srv" }),
      bad({ parent: 1, name: "a" }),
      bad({ parent: "/srv", name: "a", user: 5 }),
      bad({ parent: "/srv", name: "a", user: "" }),
    ];

    for (const body of bodies) {
      const local = await outcome(await post(app, "/api/hosts/local/fs/mkdir", body));
      const remote = await outcome(await post(app, "/api/hosts/nas/fs/mkdir", body));
      expect([body, local.status]).toEqual([body, 400]);
      expect([body, remote]).toEqual([body, local]);
    }
  });

  test("a valid start body reaches the service the same way on both hosts, and unknown fields are dropped", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]));
    const body = bad({ path: "/srv/p", name: "x", user: "alice", addTrust: true, evil: 1 });
    const local = await outcome(await post(app, "/api/hosts/local/instances", body));
    const remote = await outcome(await post(app, "/api/hosts/nas/instances", body));
    expect(local.status).toBe(201);
    expect(remote).toEqual(local);
    expect(local.body).not.toHaveProperty("evil");
    expect(node.starts).toEqual([{ path: "/srv/p", name: "x", user: "alice", addTrust: true }]);
  });
});

describe("node and update routes", () => {
  const upPost = async (app: App, route: string, body: unknown) =>
    await app.request(route, {
      method: "POST",
      headers: JSON_H,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const hostCfg = (id: string): HostConfig => ({
    id,
    name: id,
    url: "https://x",
    ca: "pem",
    auth: { type: "secret", secret: "s" },
  });

  test("GET node returns name and version for local and for a node", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]));
    expect(await (await get(app, "/api/hosts/nas/node")).json()).toEqual({
      ok: true,
      name: "nas",
      version: VERSION,
      platform: process.platform,
      clone: false,
      clients: [],
    });
    expect(await (await get(app, "/api/hosts/local/node")).json()).toEqual({
      ok: true,
      name: "box",
      version: VERSION,
      platform: process.platform,
      clone: false,
      clients: [],
    });
  });

  test("the host list passes on the platform of a node, cut to 20 characters, and ignores a value that is not text", async () => {
    const mk = (platform: unknown): HostClient => ({
      ...noStream,
      call: () => Promise.resolve({ status: 200, body: { ok: true, name: "n", version: "1.4.0", platform } }),
    });
    const app = hub(
      [hostCfg("a"), hostCfg("b"), hostCfg("c")],
      new Map([
        ["a", mk("win32")],
        ["b", mk("x".repeat(50))],
        ["c", mk(7)],
      ]),
    );
    const list = await hostList(app);
    expect(rowOf(list, "a").platform).toBe("win32");
    expect(rowOf(list, "b").platform).toBe("x".repeat(20));
    expect(rowOf(list, "c").platform).toBeUndefined();
  });

  test("the host list passes on the service definition of a node and ignores a bad one", async () => {
    const mk = (definition: unknown): HostClient => ({
      ...noStream,
      call: () => Promise.resolve({ status: 200, body: { ok: true, name: "n", version: "1.4.0", definition } }),
    });
    const app = hub(
      [hostCfg("a"), hostCfg("b"), hostCfg("c"), hostCfg("d")],
      new Map([
        ["a", mk({ installed: 1, required: 2 })],
        ["b", mk({ installed: "1", required: 2 })],
        ["c", mk({ installed: 1.5, required: 2 })],
        ["d", mk(undefined)],
      ]),
    );
    const list = await hostList(app);
    expect(rowOf(list, "a").definition).toEqual({ installed: 1, required: 2 });
    for (const id of ["b", "c", "d"]) expect(rowOf(list, id).definition).toBeUndefined();
  });

  test("the host list takes a node's version from its probe answer", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.resolve({ status: 200, body: { ok: true, name: "nas", version: "1.4.0" } }),
    };
    const old: HostClient = {
      ...noStream,
      call: () => Promise.resolve({ status: 200, body: { ok: true, name: "old" } }),
    };
    const app = hub(
      [hostCfg("nas"), hostCfg("old")],
      new Map([
        ["nas", client],
        ["old", old],
      ]),
    );
    expect(await (await get(app, "/api/hosts")).json()).toEqual([
      {
        id: "local",
        name: "box",
        status: "ok",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: false,
      },
      { id: "nas", name: "nas", status: "ok", source: "config", version: "1.4.0", stale: false, sessions: true },
      { id: "old", name: "old", status: "ok", source: "config", stale: false, sessions: true },
    ]);
  });

  test("POST update reaches the node updater with the release only, and answers 202 with the report", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]));
    const response = await upPost(app, "/api/hosts/nas/update", { release: "v1.1.0", url: "https://evil.example/x" });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(restarting);
    const r2 = await upPost(app, "/api/hosts/nas/update", {});
    expect(r2.status).toBe(202);
    expect(node.updates).toEqual(["v1.1.0", undefined]);
  });

  test("POST update on local reaches the hub's own updater with the accepted body only", async () => {
    const up = fakeUpdater({ status: "up-to-date", from: "1.1.0", clients: [] });
    const app = hub([], new Map(), { update: up.update });
    const response = await upPost(app, "/api/hosts/local/update", { release: "v1.1.0", evil: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "up-to-date", from: "1.1.0", clients: [] });
    expect(up.updates).toEqual(["v1.1.0"]);
  });

  test("a bad release gets the same 400 from local and from a remote host, and reaches no updater", async () => {
    const node = await startNode("nas");
    const up = fakeUpdater();
    const app = hub([node.host], new Map([["nas", node.client]]), { update: up.update });

    for (const body of [
      "{bad",
      JSON.stringify([]),
      JSON.stringify({ release: 5 }),
      JSON.stringify({ release: "latest" }),
      JSON.stringify({ release: "v1.0.0/../../x" }),
    ]) {
      const local = await upPost(app, "/api/hosts/local/update", body);
      const remote = await upPost(app, "/api/hosts/nas/update", body);
      const localOutcome = { status: local.status, body: (await local.json()) as unknown };
      expect([body, localOutcome.status]).toEqual([body, 400]);
      expect([body, { status: remote.status, body: (await remote.json()) as unknown }]).toEqual([body, localOutcome]);
    }

    expect(node.updates).toEqual([]);
    expect(up.updates).toEqual([]);
  });

  test("the remote update call waits up to 180 seconds; GET node uses the normal timeout", async () => {
    const calls: unknown[][] = [];
    const client: HostClient = {
      ...noStream,
      call: (method, path, options) => {
        calls.push([method, path, options?.json, options?.timeoutMs]);
        return Promise.resolve({ status: 202, body: restarting });
      },
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { requestTimeoutMs: 1_234 });
    expect((await upPost(app, "/api/hosts/nas/update", { release: "v1.1.0", evil: 1 })).status).toBe(202);
    await get(app, "/api/hosts/nas/node");
    expect(calls).toEqual([
      ["POST", "/api/update", { release: "v1.1.0" }, 180_000],
      ["GET", "/api/node", undefined, 1_234],
    ]);
  });

  test("an older node that answers 404 gives a 404 through the hub", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.resolve({ status: 404, body: { error: "not found" } }),
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await upPost(app, "/api/hosts/nas/update", {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not found" });
  });

  test("a node refusal passes through with its status", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.resolve({ status: 409, body: { error: "another update is running on this machine" } }),
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await upPost(app, "/api/hosts/nas/update", {});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "another update is running on this machine" });
  });

  test("the hub logs an audit line for a remote and a local update", async () => {
    const node = await startNode("nas");
    const app = hub([node.host], new Map([["nas", node.client]]), { update: fakeUpdater().update });
    await upPost(app, "/api/hosts/nas/update", { release: "v1.1.0" });
    await upPost(app, "/api/hosts/local/update", {});
    const audit = logged.filter((line) => line.startsWith("audit user="));
    expect(audit).toEqual([
      "audit user=kir role=admin host=nas POST /api/hosts/nas/update 202",
      "audit user=kir role=admin host=local POST /api/hosts/local/update 202",
    ]);
    expect(logged.some((line) => /^audit caller=\S+ POST \/api\/update 202$/.test(line))).toBe(true);
  });
});

describe("clone, repo list and login forwarding", () => {
  const LOGIN_ID = "0123456789abcdef0123456789abcdef";
  const CLONE_ID = "fedcba9876543210fedcba9876543210";
  const hostCfg = (id: string): HostConfig => ({
    id,
    name: id,
    url: "https://x",
    ca: "pem",
    auth: { type: "secret", secret: "s" },
  });
  const send = async (app: App, method: string, route: string, body?: unknown) =>
    await app.request(route, {
      method,
      headers: method === "GET" ? {} : JSON_H,
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });

  function recorder(status = 200, body: unknown = { ok: true }) {
    const calls: unknown[][] = [];
    const client: HostClient = {
      ...noStream,
      call: (method, path, options) => {
        calls.push([method, path, options?.query, options?.json, options?.timeoutMs]);
        return Promise.resolve({ status, body });
      },
    };
    return { calls, client };
  }

  function fakeCloner() {
    const seen: unknown[][] = [];
    const cloner: Cloner = {
      cloneStart: (input) => (
        seen.push(["clone", input]),
        Promise.resolve({ id: CLONE_ID, path: `${input.parent}/r` })
      ),
      cloneStatus: (id) => (seen.push(["cstatus", id]), Promise.resolve({ state: "done", path: "/p/r" })),
      repos: (name) => (
        seen.push(["repos", name]),
        Promise.resolve({
          groups: [{ owner: "me", repos: [{ name: "r", private: false, pushedAt: "2026-01-01T00:00:00Z" }] }],
        })
      ),
      loginStart: (name) => (
        seen.push(["login", name]),
        Promise.resolve({ id: LOGIN_ID, code: "ABCD-1234", url: "https://github.com/login/device" })
      ),
      loginStatus: (id) => (seen.push(["status", id]), Promise.resolve({ state: "failed", error: "denied" })),
      activeClones: () => [],
    };
    return { seen, cloner };
  }

  for (const prefix of ["/api/hosts", "/cli/api/hosts"]) {
    test(`${prefix}: the five routes reach a real node with the hub credential`, async () => {
      const stub = fakeCloner();
      const node = await startNode("nas", { cloner: stub.cloner });
      const registry = await HostRegistry.load({
        stateDir: tmp(),
        hosts: [node.host],
        clients: new Map([["nas", node.client]]),
        makeClient: () => node.client,
      });
      const cli = {
        issuer: "i",
        clientId: "c",
        auth: ((context, next) => (
          context.set("user" as never, { sub: "u1", username: "kir", role: "admin" } as never),
          next()
        )) as MiddlewareHandler,
        makeClient: () => node.client,
        enrollment: { hubKeys: [] },
      };
      const app = testHubApp({
        sshUsable,
        cfg: {
          name: "box",
          hosts: [node.host],
          roots: ["/srv"],
          publicUrl: "https://rc.example.com",
        } as unknown as Config,
        instances: localSvc,
        userAuth,
        hosts: registry,
        cli: cli,
      });
      const base = `${prefix}/nas`;
      const clone = await send(app, "POST", `${base}/clone`, { repo: "o/r", parent: "/p", user: "alice", evil: 1 });
      expect(clone.status).toBe(202);
      expect(await clone.json()).toEqual({ id: CLONE_ID, path: "/p/r" });
      const cst = await get(app, `${base}/clone/${CLONE_ID}`);
      expect(cst.status).toBe(200);
      expect(await cst.json()).toEqual({ state: "done", path: "/p/r" });
      const repos = await get(app, `${base}/github/repos?user=alice&evil=1`);
      expect(repos.status).toBe(200);
      expect(((await repos.json()) as { groups: { owner: string }[] }).groups[0].owner).toBe("me");
      const login = await send(app, "POST", `${base}/github/login`, { user: "alice", evil: 1 });
      expect(login.status).toBe(202);
      expect(await login.json()).toEqual({ id: LOGIN_ID, code: "ABCD-1234", url: "https://github.com/login/device" });
      const st = await get(app, `${base}/github/login/${LOGIN_ID}`);
      expect(st.status).toBe(200);
      expect(await st.json()).toEqual({ state: "failed", error: "denied" });
      expect(stub.seen).toEqual([
        ["clone", { repo: "o/r", parent: "/p", user: "alice" }],
        ["cstatus", CLONE_ID],
        ["repos", "alice"],
        ["login", "alice"],
        ["status", LOGIN_ID],
      ]);
      for (const headers of node.seen) expect(headers.get("authorization")).toBe(`Bearer ${node.secret}`);
    });
  }

  test("each route calls the node with the right path, query, body and timeout", async () => {
    const rec = recorder();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]), { requestTimeoutMs: 1_234 });
    await send(app, "POST", "/api/hosts/nas/clone", { repo: "o/r", parent: "/p", evil: 1 });
    await get(app, `/api/hosts/nas/clone/${CLONE_ID}?evil=1`);
    await get(app, "/api/hosts/nas/github/repos?user=alice&evil=1");
    await get(app, "/api/hosts/nas/github/repos");
    await send(app, "POST", "/api/hosts/nas/github/login", { user: "alice", evil: 1 });
    await send(app, "POST", "/api/hosts/nas/github/login", {});
    await get(app, `/api/hosts/nas/github/login/${LOGIN_ID}?evil=1`);
    expect(rec.calls).toEqual([
      ["POST", "/api/clone", undefined, { repo: "o/r", parent: "/p" }, 1_234],
      ["GET", `/api/clone/${CLONE_ID}`, undefined, undefined, 1_234],
      ["GET", "/api/github/repos", { user: "alice" }, undefined, 120_000],
      ["GET", "/api/github/repos", undefined, undefined, 120_000],
      ["POST", "/api/github/login", undefined, { user: "alice" }, 20_000],
      ["POST", "/api/github/login", undefined, {}, 20_000],
      ["GET", `/api/github/login/${LOGIN_ID}`, undefined, undefined, 1_234],
    ]);
  });

  test("an invalid request gets 400 before any node call", async () => {
    const rec = recorder();
    const app = hub([hostCfg("nas")], new Map([["nas", rec.client]]));

    for (const body of [
      "{bad",
      "[]",
      "{}",
      JSON.stringify({ repo: "o/r" }),
      JSON.stringify({ repo: "o/r", parent: "/p", user: "" }),
      JSON.stringify({ repo: 1, parent: "/p" }),
    ]) {
      expect([body, (await send(app, "POST", "/api/hosts/nas/clone", body)).status]).toEqual([body, 400]);
    }

    for (const body of ["{bad", "[]", JSON.stringify({ user: "" }), JSON.stringify({ user: 5 })]) {
      expect([body, (await send(app, "POST", "/api/hosts/nas/github/login", body)).status]).toEqual([body, 400]);
    }

    const empty = await get(app, "/api/hosts/nas/github/repos?user=");
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: "user must not be empty" });

    for (const id of ["abc", LOGIN_ID.toUpperCase(), `${LOGIN_ID}0`, "..%2Fnode", "0123456789abcdef0123456789abcdeg"]) {
      const answer = await get(app, `/api/hosts/nas/github/login/${id}`);
      expect([id, answer.status]).toEqual([id, 400]);
    }

    expect(await (await get(app, "/api/hosts/nas/github/login/abc")).json()).toEqual({ error: "invalid login id" });
    for (const id of ["abc", CLONE_ID.toUpperCase(), `${CLONE_ID}0`, "..%2Fnode"])
      expect([id, (await get(app, `/api/hosts/nas/clone/${id}`)).status]).toEqual([id, 400]);
    expect(await (await get(app, "/api/hosts/nas/clone/abc")).json()).toEqual({ error: "invalid clone id" });
    expect(rec.calls).toEqual([]);
  });

  test("local rejects a bad clone body the same way", async () => {
    const stub = fakeCloner();
    const app = testHubApp({
      sshUsable,
      cfg: { name: "box", hosts: [], roots: ["/srv"] } as unknown as Config,
      instances: localSvc,
      userAuth,
      cloner: stub.cloner,
    });
    const bad = JSON.stringify({ repo: "o/r" });
    const local = await send(app, "POST", "/api/hosts/local/clone", bad);
    const remote = await send(
      hub([hostCfg("nas")], new Map([["nas", recorder().client]])),
      "POST",
      "/api/hosts/nas/clone",
      bad,
    );
    expect(remote.status).toBe(local.status);
    expect(await remote.json()).toEqual(await local.json());
  });

  test("a node 404 and a node 409 with a code pass through", async () => {
    const paths = [
      ["POST", "/clone", { repo: "o/r", parent: "/p" }],
      ["GET", `/clone/${CLONE_ID}`],
      ["GET", "/github/repos"],
      ["POST", "/github/login", {}],
      ["GET", `/github/login/${LOGIN_ID}`],
    ] as const;
    const a1 = hub([hostCfg("nas")], new Map([["nas", recorder(404, { error: "not found" }).client]]));

    for (const [method, route, body] of paths) {
      const answer = await send(a1, method, `/api/hosts/nas${route}`, body);
      expect([method, route, answer.status, await answer.json()]).toEqual([method, route, 404, { error: "not found" }]);
    }

    const body = { error: "already exists", code: "exists", path: "/p/r" };
    const a2 = hub([hostCfg("nas")], new Map([["nas", recorder(409, body).client]]));
    const answer = await send(a2, "POST", "/api/hosts/nas/clone", { repo: "o/r", parent: "/p" });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual(body);
  });

  test("a host failure gives 502 and an unknown host 404", async () => {
    const client: HostClient = {
      ...noStream,
      call: () => Promise.reject(new HostError("nas", "timeout")),
    };
    const app = hub([hostCfg("nas")], new Map([["nas", client]]));
    const response = await send(app, "POST", "/api/hosts/nas/clone", { repo: "o/r", parent: "/p" });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "host nas: timeout", host: "nas" });
    expect((await send(app, "POST", "/api/hosts/zzz/clone", { repo: "o/r", parent: "/p" })).status).toBe(404);
  });

  test("the audit line holds no repo, user or login code", async () => {
    const app = hub(
      [hostCfg("nas")],
      new Map([["nas", recorder(202, { id: LOGIN_ID, code: "ABCD-1234", url: "u" }).client]]),
    );
    await send(app, "POST", "/api/hosts/nas/clone", { repo: "secret-org/secret-repo", parent: "/p" });
    await send(app, "POST", "/api/hosts/nas/github/login", { user: "alice" });
    await get(app, "/api/hosts/nas/github/repos?user=alice");
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([
      "audit user=kir role=admin host=nas POST /api/hosts/nas/clone 202",
      "audit user=kir role=admin host=nas POST /api/hosts/nas/github/login 202",
    ]);
    expect(logged.join("\n")).not.toMatch(/secret-repo|ABCD-1234|alice/);
  });

  test("a response over 1 MiB is still refused with the longer timeouts", async () => {
    const primary = await startNode("nas");
    // The list of repositories that /github/repos answers, with one repository name that is longer than the body limit.
    const repoGroups = [
      {
        owner: "acme",
        repos: [{ name: "a".repeat(MAX_BODY_BYTES + 1), private: false, pushedAt: "2026-01-01T00:00:00Z" }],
      },
    ];
    const big = createHostClient(primary.host, secretAuthorizer(primary.secret), {
      fetch: (() =>
        Promise.resolve(new Response(JSON.stringify(repoGroups), { status: 200 }))) as unknown as typeof fetch,
    });
    const app = hub([primary.host], new Map([["nas", big]]));
    const response = await get(app, "/api/hosts/nas/github/repos");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "host nas: bad response", host: "nas" });
  });
});

describe("host list stale flags", () => {
  const nodeBody = (version: string, clients: { version?: string }[] = []) => ({
    ok: true,
    name: "n",
    version,
    clients,
  });
  const fakeNode = (body: unknown): HostClient =>
    ({ call: () => Promise.resolve({ status: 200, body }) }) as unknown as HostClient;
  const cfgHost = (id: string) =>
    ({ id, name: id, url: "https://localhost:1", auth: { type: "secret", secret: "s" } }) as HostConfig;
  const release = (version: string, checkedAt = new Date().toISOString()) => ({ version, checkedAt });

  async function list(options: {
    version: string;
    latest?: { peek: () => ReturnType<typeof release> | undefined; get: () => Promise<ReturnType<typeof release>> };
    localClients?: { version?: string }[];
    nodes?: Record<string, HostClient>;
  }) {
    const nodes = options.nodes ?? {};
    const local = new Hono();
    local.get("/node", (context) => context.json({ clients: options.localClients ?? [] }));
    const registry = HostRegistry.memory(Object.keys(nodes).map(cfgHost), new Map(Object.entries(nodes)));
    const api = forwardingRouter({
      cfg: { name: "box" } as unknown as Config,
      local,
      registry,
      version: options.version,
      ...(options.latest ? { latest: options.latest } : {}),
    });
    const response = await api.request("/");
    expect(response.status).toBe(200);
    return (await response.json()) as HostRow[];
  }

  const latest = (version: string) => ({
    peek: () => release(version),
    get: () => Promise.resolve(release(version)),
  });

  test("the hub older than the latest release is stale with that target", async () => {
    const rows = await list({ version: "0.8.2", latest: latest("0.8.3") });
    expect(rows[0]).toMatchObject({ id: "local", stale: true, target: "0.8.3" });
  });
  test("the hub at the latest release with an old client is stale", async () => {
    const rows = await list({ version: "0.8.3", latest: latest("0.8.3"), localClients: [{ version: "0.8.2" }] });
    expect(rows[0]).toMatchObject({ stale: true, target: "0.8.3" });
  });
  test("the hub at the latest release without old clients is not stale", async () => {
    expect((await list({ version: "0.8.3", latest: latest("0.8.3") }))[0]).toMatchObject({
      stale: false,
      target: "0.8.3",
    });
  });
  test("a dev hub is not stale and its nodes have no target", async () => {
    const rows = await list({ version: "dev", latest: latest("0.8.3"), nodes: { nas: fakeNode(nodeBody("0.1.0")) } });
    expect(rows[0].stale).toBe(false);
    expect(rows[1].stale).toBe(false);
    expect("target" in rows[1]).toBe(false);
  });
  test("a hub that runs a test build is not stale and is no target for its nodes", async () => {
    const rows = await list({
      version: "0.33.1-test.ssh.5bf4ca1",
      latest: latest("0.33.0"),
      nodes: { nas: fakeNode(nodeBody("0.32.0")) },
    });
    expect(rows[0]).toMatchObject({ id: "local", stale: false, target: "0.33.0" });
    expect(rows[1].stale).toBe(false);
    expect("target" in rows[1]).toBe(false);
  });
  test("a hub on a test build is offered the release with the same number", async () => {
    const version = "0.39.0-test.main.9458f5f";
    const rows = await list({ version, latest: latest("0.39.0"), localClients: [{ version }] });
    expect(rows[0]).toMatchObject({ stale: true, target: "0.39.0" });
  });
  test("a node on a test build is stale against a hub release with the same or a higher number", async () => {
    const nodes = {
      new: fakeNode(nodeBody("0.33.1-test.ssh.5bf4ca1")),
      same: fakeNode(nodeBody("0.33.0-test.ssh.5bf4ca1")),
      old: fakeNode(nodeBody("0.32.0-test.ssh.5bf4ca1")),
    };
    const rows = await list({ version: "0.33.0", nodes });
    expect(rowOf(rows, "new")).toMatchObject({ stale: false, target: "0.33.0" });
    expect(rowOf(rows, "same")).toMatchObject({ stale: true, target: "0.33.0" });
    expect(rowOf(rows, "old")).toMatchObject({ stale: true, target: "0.33.0" });
  });
  test("a hub and a client that run test builds are not stale against the latest release", async () => {
    const rows = await list({
      version: "0.33.1-test.ssh.5bf4ca1",
      latest: latest("0.33.0"),
      localClients: [{ version: "0.33.1-test.ssh.5bf4ca1" }],
    });
    expect(rows[0].stale).toBe(false);
  });
  test("a node older than the hub is stale with the hub's version as target", async () => {
    const rows = await list({ version: "0.8.3", nodes: { nas: fakeNode(nodeBody("0.8.1")) } });
    expect(rows[1]).toMatchObject({ id: "nas", stale: true, target: "0.8.3" });
  });
  test("a node with only an old client is stale", async () => {
    const rows = await list({ version: "0.8.3", nodes: { nas: fakeNode(nodeBody("0.8.3", [{ version: "0.8.0" }])) } });
    expect(rows[1]).toMatchObject({ stale: true, target: "0.8.3" });
  });
  test("a node at the hub's version with no clients is not stale", async () => {
    const rows = await list({ version: "0.8.3", nodes: { nas: fakeNode(nodeBody("0.8.3")) } });
    expect(rows[1]).toMatchObject({ stale: false, target: "0.8.3" });
  });
  test("an offline node is not stale and has no target", async () => {
    const down = {
      call: () => Promise.reject(new HostError("nas", "unreachable")),
    } as unknown as HostClient;
    const rows = await list({ version: "0.8.3", nodes: { nas: down } });
    expect(rows[1]).toMatchObject({ status: "offline", stale: false });
    expect("target" in rows[1]).toBe(false);
  });
  test("a node with an unknown version is not stale", async () => {
    const rows = await list({
      version: "0.8.3",
      nodes: { nas: fakeNode(nodeBody("dev", [{ version: "0.8.3+abc" }])) },
    });
    expect(rows[1].stale).toBe(false);
  });
  test("the list never waits on GitHub: get never resolves and peek is empty", async () => {
    let calls = 0;
    const l0 = Date.now();
    const rows = await list({
      version: "0.8.2",
      latest: { peek: () => undefined, get: () => (calls++, new Promise(() => {})) },
    });
    expect(Date.now() - l0).toBeLessThan(1_000);
    expect(rows[0].stale).toBe(false);
    expect("target" in rows[0]).toBe(false);
    expect(calls).toBe(1);
  });
  test("a failing get leaves the list normal and starts no unhandled rejection", async () => {
    const rows = await list({
      version: "0.8.2",
      latest: { peek: () => undefined, get: () => Promise.reject(new Error("offline")) },
    });
    expect(rows[0]).toMatchObject({ id: "local", stale: false });
  });
  test("a fresh cached release starts no refresh; an old one does", async () => {
    let calls = 0;
    const get = () => Promise.resolve((calls++, release("0.8.3")));
    await list({ version: "0.8.2", latest: { peek: () => release("0.8.3"), get } });
    expect(calls).toBe(0);
    const rows = await list({
      version: "0.8.2",
      latest: { peek: () => release("0.8.3", new Date(Date.now() - 10 * 60_000).toISOString()), get },
    });
    expect(calls).toBe(1);
    expect(rows[0]).toMatchObject({ stale: true, target: "0.8.3" });
  });
});

describe("update record", () => {
  const upPost = async (app: App, route: string) =>
    await app.request(route, { method: "POST", headers: JSON_H, body: "{}" });
  const hostCfg = (id: string): HostConfig => ({
    id,
    name: id,
    url: "https://x",
    ca: "pem",
    auth: { type: "secret", secret: "s" },
  });
  const newRecord = () => UpdateRecord.load({ stateDir: tmp() });
  const nodeClient = (answers: { status: number; body: unknown }[], version = "1.0.0"): HostClient =>
    ({
      call: (_method: string, route: string) =>
        Promise.resolve(
          route === "/api/node" ? { status: 200, body: { ok: true, name: "nas", version } } : defined(answers.shift()),
        ),
    }) as unknown as HostClient;
  const entryOf = (record: UpdateRecord, host: string) => record.list().find((entry) => entry.host === host);

  test("a node update writes running with the probed version, and the audit line is unchanged", async () => {
    const record = await newRecord();
    let during: unknown;
    const client = {
      call: (_method: string, route: string) => {
        if (route === "/api/node")
          return Promise.resolve({ status: 200, body: { ok: true, name: "nas", version: "1.0.0" } });
        during = entryOf(record, "nas");
        return Promise.resolve({ status: 200, body: { status: "up-to-date", from: "1.0.0", clients: [] } });
      },
    } as unknown as HostClient;
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    const response = await upPost(app, "/api/hosts/nas/update");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "up-to-date", from: "1.0.0", clients: [] });
    expect(during).toMatchObject({ status: "running", from: "1.0.0", startedBy: "kir" });
    expect(entryOf(record, "nas")).toMatchObject({ status: "up-to-date", startedBy: "kir" });
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([
      "audit user=kir role=admin host=nas POST /api/hosts/nas/update 200",
    ]);
  });
  test("the stop signal of the hub ends the wait for a restarting node", async () => {
    const record = await newRecord();
    const stop = new AbortController();
    const bus = testHubBus();
    const presence = { list: () => [] };
    const client = nodeClient([
      { status: 202, body: { status: "restarting", from: "1.0.0", to: "1.1.0", clients: [] } },
    ]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), {
      updates: record,
      presence,
      bus,
      stopSignal: stop.signal,
    });
    const before = bus.open("host.presence");
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(202);
    // The wait for the node listens for its presence until it ends.
    expect(bus.open("host.presence")).toBe(before + 1);
    stop.abort();
    const end = Date.now() + 5000;
    while (bus.open("host.presence") !== before && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bus.open("host.presence")).toBe(before);
    expect(entryOf(record, "nas")).toMatchObject({ status: "running" });
  });
  test("a report with helper, authentik and unknown fields is accepted, and its warning is recorded", async () => {
    const record = await newRecord();
    const body = {
      status: "up-to-date",
      from: "1.0.0",
      clients: [],
      helper: { status: "skipped", future: true },
      authentik: { status: "failed", error: "no token" },
      somethingNew: 1,
    };
    const client = nodeClient([{ status: 200, body }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    const response = await upPost(app, "/api/hosts/nas/update");
    expect(response.status).toBe(200);
    expect(entryOf(record, "nas")).toMatchObject({ status: "up-to-date", warning: "authentik: no token" });
  });
  test("a report without helper and authentik is accepted and has no warning", async () => {
    const record = await newRecord();
    const client = nodeClient([{ status: 200, body: { status: "up-to-date", from: "1.0.0", clients: [] } }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(200);
    expect(entryOf(record, "nas")?.warning).toBeUndefined();
  });
  test("local starts from the hub version and stays running after a restart answer", async () => {
    const record = await newRecord();
    const up = fakeUpdater();
    const app = hub([], new Map(), { update: up.update, updates: record });
    expect((await upPost(app, "/api/hosts/local/update")).status).toBe(202);
    expect(entryOf(record, "local")).toMatchObject({ status: "running", from: VERSION, startedBy: "kir" });
  });
  test("a 409 that another update runs leaves the first entry as it is", async () => {
    const record = await newRecord();
    const first = {
      host: "nas",
      startedAt: new Date().toISOString(),
      startedBy: "ann",
      from: "0.9.0",
      status: "running" as const,
    };
    await record.set(first);
    const client = nodeClient([{ status: 409, body: { error: "another update is running on this machine" } }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(409);
    expect(entryOf(record, "nas")).toEqual(first);
  });
  test("other error answers are recorded as failed with the error text", async () => {
    for (const [status, error] of [
      [404, "not found"],
      [409, "this process is not the installed service"],
      [400, "release must be a version tag such as v1.2.3"],
      [500, "internal error"],
    ] as const) {
      const record = await newRecord();
      const client = nodeClient([{ status, body: { error } }]);
      const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
      expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(status);
      expect(entryOf(record, "nas")).toMatchObject({ status: "failed", error });
    }
  });
  test("a host error (502) is recorded as failed", async () => {
    const record = await newRecord();
    const client = {
      call: (_method: string, route: string) =>
        route === "/api/node"
          ? Promise.resolve({ status: 200, body: { version: "1.0.0" } })
          : Promise.reject(new HostError("nas", "unreachable")),
    } as unknown as HostClient;
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(502);
    expect(entryOf(record, "nas")).toMatchObject({ status: "failed" });
    expect(entryOf(record, "nas")?.error).toBeTruthy();
  });
  test("a node that does not answer the probe starts from unknown", async () => {
    const record = await newRecord();
    const client = {
      call: (_method: string, route: string) =>
        route === "/api/node"
          ? Promise.reject(new HostError("nas", "unreachable"))
          : Promise.resolve({ status: 200, body: { status: "up-to-date", from: "x", clients: [] } }),
    } as unknown as HostClient;
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    await upPost(app, "/api/hosts/nas/update");
    expect(entryOf(record, "nas")?.from).toBe("unknown");
  });
  test("an unknown host writes no entry, and without a record nothing is recorded", async () => {
    const record = await newRecord();
    const app = hub([], new Map(), { updates: record });
    expect((await upPost(app, "/api/hosts/nope/update")).status).toBe(404);
    expect(record.list()).toEqual([]);
    const plain = hub([], new Map(), { update: fakeUpdater().update });
    expect((await upPost(plain, "/api/hosts/local/update")).status).toBe(202);
  });
  test("a busy 409 while the probe is slow does not touch the entry, and the first update still settles", async () => {
    const record = await newRecord();
    const first = {
      host: "nas",
      startedAt: new Date().toISOString(),
      startedBy: "ann",
      from: "0.9.0",
      status: "running" as const,
    };
    await record.set(first);
    const gate = Promise.withResolvers<undefined>();
    const client = {
      call: async (_method: string, route: string) => {
        if (route === "/api/node") return (await gate.promise, { status: 200, body: { version: "1.0.0" } });
        return { status: 409, body: { error: "another update is running on this machine" } };
      },
    } as unknown as HostClient;
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    const pending = upPost(app, "/api/hosts/nas/update");
    await record.set({ ...first, status: "updated", to: "1.0.0", finishedAt: new Date().toISOString() });
    await record.set({ ...first });
    gate.resolve(undefined);
    expect((await pending).status).toBe(409);
    expect(entryOf(record, "nas")).toEqual(first);
  });
  test("a successful answer to a request that did not write leaves the other entry alone", async () => {
    const record = await newRecord();
    const first = {
      host: "nas",
      startedAt: new Date().toISOString(),
      startedBy: "ann",
      from: "0.9.0",
      status: "running" as const,
    };
    await record.set(first);
    const client = nodeClient([{ status: 200, body: { status: "up-to-date", from: "1.0.0", clients: [] } }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(200);
    expect(entryOf(record, "nas")).toEqual(first);
  });
  test("a record that fails to write still lets the update run and answer", async () => {
    const record = await newRecord();

    Reflect.set(record, "setIf", () => Promise.reject(new Error("disk full")));

    const client = nodeClient([{ status: 200, body: { status: "up-to-date", from: "1.0.0", clients: [] } }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    const response = await upPost(app, "/api/hosts/nas/update");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe("up-to-date");
  });
  test("an answer with an unknown status is recorded as failed", async () => {
    const record = await newRecord();
    const client = nodeClient([{ status: 200, body: { status: "dancing" } }]);
    const app = hub([hostCfg("nas")], new Map([["nas", client]]), { updates: record });
    expect((await upPost(app, "/api/hosts/nas/update")).status).toBe(200);
    expect(entryOf(record, "nas")).toMatchObject({ status: "failed", error: "unexpected answer from the host" });
  });
});

describe("instance settings routes", () => {
  const host = {
    id: "nas",
    name: "nas",
    url: "https://x",
    ca: "p",
    auth: { type: "secret", secret: "s" },
  } as HostConfig;
  /** A call that the hub makes to the fake node: method, path and options. */
  type NodeCall = [string, string, { json?: unknown; timeoutMs?: number }];
  const mkHub = (reply: (method: string, route: string) => { status: number; body: unknown }, calls: NodeCall[] = []) =>
    hub(
      [host],
      new Map([
        [
          "nas",
          {
            ...noStream,
            call: (method: string, route: string, options: NodeCall[2]) => (
              calls.push([method, route, options]),
              Promise.resolve(reply(method, route))
            ),
          },
        ],
      ]),
    );
  const patch = async (app: App, body: unknown, route = `/api/hosts/nas/instances/${ID}`) =>
    await app.request(route, { method: "PATCH", headers: JSON_H, body: JSON.stringify(body) });
  const ok = {
    instance: { ...inst, settings: { createSession: false, spawnMode: "worktree" } },
    previous: { createSession: true, spawnMode: "same-dir" },
  };

  test("PATCH forwards the body unchanged and returns the node answer", async () => {
    const calls: NodeCall[] = [];
    const app = mkHub(() => ({ status: 200, body: ok }), calls);
    const response = await patch(app, { createSession: false, spawnMode: "worktree" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ok);
    expect(calls[0][0]).toBe("PATCH");
    expect(calls[0][1]).toBe(`/api/instances/${ID}`);
    expect(calls[0][2].json).toEqual({ createSession: false, spawnMode: "worktree" });
    expect(calls[0][2].timeoutMs).toBeGreaterThanOrEqual(60_000);
  });
  test("PATCH passes applied false from the node to the caller", async () => {
    const body = { ...ok, applied: false };
    const response = await patch(
      mkHub(() => ({ status: 200, body })),
      { createSession: false },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  });
  test("PATCH with a bad body is 400, sends nothing to the node and writes only the generic audit line", async () => {
    const calls: NodeCall[] = [];
    const app = mkHub(() => ({ status: 200, body: ok }), calls);
    for (const bad of [{}, { createSession: "no" }, { spawnMode: "elsewhere" }, { other: 1 }])
      expect((await patch(app, bad)).status).toBe(400);
    expect(calls).toEqual([]);
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([]);
    expect(
      logged.filter(
        (line) =>
          line.startsWith("audit") && line.includes(`PATCH /api/hosts/nas/instances/${ID}`) && line.endsWith(" 400"),
      ).length,
    ).toBe(4);
  });
  test("PATCH forwards only the parsed fields", async () => {
    const calls: NodeCall[] = [];
    await patch(
      mkHub(() => ({ status: 200, body: ok }), calls),
      { spawnMode: "worktree" },
    );
    expect(calls[0][2].json).toEqual({ spawnMode: "worktree" });
  });
  test("PATCH passes a 409 body with code and settings unchanged", async () => {
    const body = { error: "no", code: "settings_refused", settings: { createSession: true, spawnMode: "same-dir" } };
    const response = await patch(
      mkHub(() => ({ status: 409, body })),
      { spawnMode: "worktree" },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(body);
  });
  test("PATCH rejects a bad instance id with 400", async () => {
    expect(
      (
        await patch(
          mkHub(() => ({ status: 200, body: ok })),
          {},
          "/api/hosts/nas/instances/zz",
        )
      ).status,
    ).toBe(400);
  });
  test("restart forwards to the node and passes 204", async () => {
    const calls: NodeCall[] = [];
    const app = mkHub(() => ({ status: 204, body: null }), calls);
    const response = await app.request(`/api/hosts/nas/instances/${ID}/restart`, {
      method: "POST",
      headers: JSON_H,
      body: '{"addTrust":true}',
    });
    expect(response.status).toBe(204);
    expect([calls[0][0], calls[0][1]]).toEqual(["POST", `/api/instances/${ID}/restart`]);
    expect(JSON.stringify(calls[0])).toContain("addTrust");
  });
  test("the help route forwards, and a node 404 reaches the caller as 404", async () => {
    const calls: NodeCall[] = [];
    const app = mkHub(
      () => ({
        status: calls.length === 1 ? 200 : 404,
        body: calls.length === 1 ? { createSession: {} } : { error: "not found" },
      }),
      calls,
    );
    const first = await get(app, "/api/hosts/nas/instance-settings");
    expect(first.status).toBe(200);
    expect(calls[0].slice(0, 2)).toEqual(["GET", "/api/instance-settings"]);
    const second = await get(app, "/api/hosts/nas/instance-settings");
    expect(second.status).toBe(404);
  });
  test("start forwards createSession and spawnMode to the node", async () => {
    const calls: NodeCall[] = [];
    const app = mkHub(() => ({ status: 201, body: inst }), calls);
    await app.request("/api/hosts/nas/instances", {
      method: "POST",
      headers: JSON_H,
      body: JSON.stringify({ path: "/p", createSession: false, spawnMode: "worktree", extra: 1 }),
    });
    expect(calls[0][2].json).toEqual({ path: "/p", createSession: false, spawnMode: "worktree" });
  });
  test("a successful PATCH writes one audit line with old and new values", async () => {
    const app = mkHub(() => ({ status: 200, body: ok }));
    await patch(app, { createSession: false, spawnMode: "worktree" });
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=false,worktree old=true,same-dir new=false,worktree status=200`,
    ]);
  });
  test("the audit line holds no raw node text or control characters", async () => {
    const evil = {
      instance: { settings: { createSession: "x\nTOKEN=abc", spawnMode: "/etc/passwd\r\n" } },
      previous: { createSession: true, spawnMode: "bad\nline" },
    };
    await patch(
      mkHub(() => ({ status: 200, body: evil })),
      { createSession: true },
    );
    const lines = logged.filter((line) => line.includes("action=settings"));
    expect(lines).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=true,? old=true,? new=?,? status=200`,
    ]);
    expect(Array.from(lines[0], (char) => char.charCodeAt(0)).every((code) => code >= 0x20)).toBe(true);
    expect(lines[0]).not.toMatch(/TOKEN|passwd/);
  });
  test("a refused change writes one audit line with the result and the status", async () => {
    const body = { error: "x\ny", code: "settings_refused", settings: { createSession: true, spawnMode: "same-dir" } };
    await patch(
      mkHub(() => ({ status: 409, body })),
      { spawnMode: "worktree" },
    );
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=?,worktree old=true,same-dir result=refused status=409`,
    ]);
  });
  test("an undone change writes the result failed", async () => {
    const body = { error: "x", code: "settings_failed", settings: { createSession: true, spawnMode: "same-dir" } };
    await patch(
      mkHub(() => ({ status: 409, body })),
      { createSession: false },
    );
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=false,? old=true,same-dir result=failed status=409`,
    ]);
  });
  test("a failed undo writes the result undo_failed and status 500", async () => {
    await patch(
      mkHub(() => ({ status: 500, body: { error: "x\ny", code: "undo_failed" } })),
      { createSession: false, spawnMode: "same-dir" },
    );
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=false,same-dir old=?,? result=undo_failed status=500`,
    ]);
  });
  test("an unreachable node writes an audit line with status 502", async () => {
    const app = hub(
      [host],
      new Map([
        [
          "nas",
          {
            ...noStream,
            call: () => Promise.reject(new HostError("nas", "unreachable")),
          },
        ],
      ]),
    );
    expect((await patch(app, { spawnMode: "worktree" })).status).toBe(502);
    expect(logged.filter((line) => line.includes("action=settings"))).toEqual([
      `audit user=kir role=admin host=nas action=settings instance=${ID} want=?,worktree status=502`,
    ]);
  });
});

describe("host list sessions field", () => {
  const cfgHost = (id: string) =>
    ({ id, name: id, url: "https://localhost:1", auth: { type: "secret", secret: "s" } }) as HostConfig;
  const up: HostClient = {
    call: () => Promise.resolve({ status: 200, body: { ok: true, version: VERSION, clients: [] } }),
  } as unknown as HostClient;
  const down: HostClient = {
    call: () => Promise.reject(new HostError("pi", "unreachable")),
  } as unknown as HostClient;

  async function list(sessionsAvailable?: (host: string) => boolean) {
    const local = new Hono();
    local.get("/node", (context) => context.json({ clients: [] }));
    const registry = HostRegistry.memory(
      [cfgHost("nas"), cfgHost("pi")],
      new Map([
        ["nas", up],
        ["pi", down],
      ]),
    );
    const api = forwardingRouter({
      cfg: { name: "box" } as unknown as Config,
      local,
      registry,
      ...(sessionsAvailable ? { sessionsAvailable } : {}),
    });
    return (await (await api.request("/")).json()) as HostRow[];
  }

  test("each host has sessions from sessionsAvailable, local included", async () => {
    const asked: string[] = [];
    const rows = await list((host) => (asked.push(host), host !== "nas"));
    expect(rows.map((row) => [row.id, row.status, row.sessions])).toEqual([
      ["local", "ok", true],
      ["nas", "ok", false],
      ["pi", "offline", true],
    ]);
    expect(asked.sort()).toEqual(["local", "nas", "pi"]);
  });

  test("with no sessionsAvailable the field is absent", async () => {
    const rows = await list();
    expect(rows.map((row) => "sessions" in row)).toEqual([false, false, false]);
  });
});
