import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { certFingerprint } from "../src/auth/hubproof";
import { generateSecret, hashSecret } from "../src/auth/node";
import { mintSessionCookie } from "../src/auth/oidc";
import type { OidcClient } from "../src/auth/oidc";
import type { Config } from "../src/config/parse";
import { NodeStreamState } from "../src/hosts/NodeStreamState";
import { startHub } from "../src/hubmain";
import type { Instances } from "../src/instances";
import { startNode } from "../src/nodemain";
import type { PlatformDriver } from "../src/platform/driver";
import { DEFAULT_ROLES } from "../src/roles";
import { readSse } from "../src/shared/ssereader";
import { VERSION } from "../src/shared/version";
import type { UpdateReport, UpdateHooks } from "../src/updates/updater";
import { fakeTimers } from "./faketimers";
import { newNodeBus, onNodeEvent } from "./nodebus";
import { defined, noSkill, rejectsWith } from "./support";
import { testDriver } from "./testdriver";

/** The fields of the hub event payloads that the tests read. */
interface EvData {
  host?: string;
  status?: string;
  step?: string;
  line?: string;
  presence?: { host: string; status: string }[];
  updates?: { host: string }[];
  logs?: Record<string, { line: string }[]>;
}

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "rc-e2e-")));
const stoppers: (() => void)[] = [];
afterAll(() => {
  stoppers.forEach((stop) => {
    stop();
  });
});

const quiet = async <Result>(action: () => Promise<Result>): Promise<Result> => {
  const log = console.log;

  console.log = () => {};

  try {
    return await action();
  } finally {
    console.log = log;
  }
};

const common = {
  scope: "system",
  unitDir: "/x",
  serviceUser: "root",
  serviceHome: "/root",
  servicePath: "/bin",
  claudeBin: "/bin/claude",
  claudeRcArgs: [],
  namePrefix: "",
} as const;

function fakeInstances(tag: string) {
  const started: { path: string; name?: string }[] = [];
  const svc = {
    list: () =>
      Promise.resolve([{ id: "0123456789ab", path: "/p", name: `${tag}-one`, state: "active", startedAt: null }]),
    start: (input: { path: string; name?: string }) => {
      started.push(input);
      return Promise.resolve({
        id: "0123456789ab",
        path: input.path,
        name: input.name ?? "n",
        state: "active",
        startedAt: null,
      });
    },
    stop: () => Promise.resolve(),
    logs: () => Promise.resolve(""),
    trustFilter: () => Promise.resolve(() => false),
  } as unknown as Instances;
  return { svc, started };
}

/** A Linux driver with fake instances and no cloner, as a node or hub with a fake backend had before the driver. */
const fakeDriver = (cfg: Config, instances: unknown, over: Partial<PlatformDriver> = {}) =>
  testDriver(cfg, { instances: () => instances as Instances, identityFor: undefined, ...over });

const stubOidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve({ sub: "u1", name: "Ann" }),
};
const user = { sub: "u1", name: "Ann", username: "kir", role: "admin" as const };

async function setup() {
  const nodeRoot = tmp();
  const stateDir = tmp();
  const sec = generateSecret();
  const nodeFake = fakeInstances("pi");
  const nodeCfg = {
    ...common,
    mode: "node",
    name: "pi",
    port: 0,
    host: "127.0.0.1",
    publicUrl: "",
    roots: [nodeRoot],
    hosts: [],
    node: { tls: { stateDir, names: ["localhost", "127.0.0.1"] }, auth: { hubKeys: [], secretHashes: [sec.sha256] } },
  } as unknown as Config;
  const node = await quiet(() =>
    startNode(nodeCfg, {
      driver: fakeDriver(nodeCfg, nodeFake.svc),
      sshDir: path.join(tmp(), "ssh"),
      deploySkill: noSkill,
    }),
  );
  stoppers.push(() => {
    node.stop();
  });
  const certPem = readFileSync(path.join(stateDir, "node-cert.pem"), "utf8");

  const hubFake = fakeInstances("hub");
  const hubCfg = {
    ...common,
    mode: "hub",
    stateDir: tmp(),
    name: "hub",
    port: 0,
    host: "127.0.0.1",
    publicUrl: "https://rc.example.com",
    roots: [tmp()],
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
      roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
    },
    hosts: [
      {
        id: "nas",
        name: "NAS",
        url: `https://localhost:${node.port}`,
        ca: certPem,
        auth: { type: "secret", secret: sec.secret },
      },
    ],
  } as unknown as Config;
  const hub = await quiet(() =>
    startHub(hubCfg, {
      driver: fakeDriver(hubCfg, hubFake.svc),
      oidc: stubOidc,
      sshDir: path.join(tmp(), "ssh"),
      deploySkill: noSkill,
    }),
  );
  stoppers.push(() => {
    hub.stop();
  });
  const cookie = await mintSessionCookie(hubCfg, user, Date.now() + 3600_000);
  const headers = (extra: Record<string, string> = {}) => ({ cookie, "content-type": "application/json", ...extra });
  const hubUrl = (route: string) => `http://127.0.0.1:${hub.port}${route}`;
  return { node, hub, nodeFake, hubFake, nodeRoot, certPem, sec, headers, hubUrl };
}

describe("hub + node end to end", () => {
  test("the host list shows both ok; instances and fs go through to the node", async () => {
    const ctx = await setup();
    // The client copies on the machine running the test decide `clientVersion` and `noClient`, and the latest release decides `stale` and `target`, so they are left out here.
    // `sessions` of a node depends on whether its first list has reached the hub store yet, so only local keeps it.
    const hosts = (await (await fetch(ctx.hubUrl("/api/hosts"), { headers: ctx.headers() })).json()) as {
      id: string;
      sessions?: unknown;
      clientVersion?: unknown;
      noClient?: unknown;
      stale?: unknown;
      target?: unknown;
      [key: string]: unknown;
    }[];

    const list = hosts.map(
      ({ clientVersion: _client, noClient: _none, stale: _stale, target: _target, sessions, ...host }) =>
        host.id === "local" ? { ...host, sessions } : host,
    );
    expect(list).toEqual([
      { id: "local", name: "hub", status: "ok", version: VERSION, platform: process.platform, sessions: false },
      { id: "nas", name: "NAS", status: "ok", source: "config", version: VERSION, platform: process.platform },
    ]);
    expect(
      await (await fetch(ctx.hubUrl("/api/hosts/nas/instances"), { headers: ctx.headers() })).json(),
    ).toMatchObject([{ name: "pi-one" }]);
    const created = await fetch(ctx.hubUrl("/api/hosts/nas/instances"), {
      method: "POST",
      headers: ctx.headers(),
      body: JSON.stringify({ path: "/proj", name: "x" }),
    });
    expect(created.status).toBe(201);
    expect(ctx.nodeFake.started).toEqual([{ path: "/proj", name: "x" }]);
    expect(ctx.hubFake.started).toEqual([]);
    const fs = await (await fetch(ctx.hubUrl("/api/hosts/nas/fs"), { headers: ctx.headers() })).text();
    expect(fs).toContain(JSON.stringify(ctx.nodeRoot).slice(1, -1));
  });

  test("the list a node sends on its stream reaches the hub sessions stream", async () => {
    const ctx = await setup();
    // The node has no claudeHome, so its index sends `available: false`. Only the node stream, fed into the store, gives `unavailable`.
    const abort = new AbortController();
    const response = await fetch(ctx.hubUrl("/api/sessions/events"), { headers: ctx.headers(), signal: abort.signal });
    expect(response.status).toBe(200);

    const nasStatus = (event: { event: string; data: string }): string | undefined => {
      const data = JSON.parse(event.data) as {
        hosts: { id: string; status: string }[];
        host: { id: string; status: string };
      };
      return event.event === "snapshot"
        ? data.hosts.find((host) => host.id === "nas")?.status
        : data.host.id === "nas"
          ? data.host.status
          : undefined;
    };

    let status: string | undefined;

    for await (const event of readSse(defined(response.body))) {
      status = nasStatus(event);
      if (status === "unavailable") break;
    }

    abort.abort();
    expect(status).toBe("unavailable");
  });

  test("a request straight to the node with the wrong secret or none is 401", async () => {
    const ctx = await setup();
    const url = `https://localhost:${ctx.node.port}/api/node`;
    const tls = { ca: ctx.certPem };
    expect(
      (await fetch(url, { tls, headers: { authorization: `Bearer ${generateSecret().secret}` } } as RequestInit))
        .status,
    ).toBe(401);
    expect((await fetch(url, { tls } as RequestInit)).status).toBe(401);
    expect(
      (await fetch(url, { tls, headers: { authorization: `Bearer ${ctx.sec.secret}` } } as RequestInit)).status,
    ).toBe(200);
    expect(hashSecret(ctx.sec.secret)).toBe(ctx.sec.sha256);
  });

  test("after the node stops the hub lists it offline while local still works", async () => {
    const ctx = await setup();
    ctx.node.stop();
    const list = (await (await fetch(ctx.hubUrl("/api/hosts"), { headers: ctx.headers() })).json()) as unknown[];
    expect(list[0]).toMatchObject({ id: "local", name: "hub", status: "ok", version: VERSION });
    expect(list[1]).toMatchObject({ id: "nas", status: "offline" });
    expect((await fetch(ctx.hubUrl("/api/hosts/local/instances"), { headers: ctx.headers() })).status).toBe(200);
    const response = await fetch(ctx.hubUrl("/api/hosts/nas/instances"), { headers: ctx.headers() });
    expect(response.status).toBe(502);
  });

  test("the hub itself needs a session", async () => {
    const ctx = await setup();
    expect((await fetch(ctx.hubUrl("/api/hosts"))).status).toBe(401);
    expect((await fetch(ctx.hubUrl("/healthz"))).status).toBe(200);
  });
});

describe("hub key enrollment end to end", () => {
  test("a node set up with the key from enrollment is added with host add and lists instances through the hub", async () => {
    const hubFake = fakeInstances("hub");
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      cliAuth: { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" },
      hosts: [],
    } as unknown as Config;
    const cliVerify = () =>
      Promise.resolve({
        sub: "u1",
        name: "Ann",
        preferred_username: "kir",
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, hubFake.svc),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        cliVerify,
      }),
    );
    stoppers.push(() => {
      hub.stop();
    });
    const cliH = { authorization: "Bearer cli-token", "content-type": "application/json" };
    const hubUrl = (route: string) => `http://127.0.0.1:${hub.port}${route}`;

    const enr = (await (await fetch(hubUrl("/cli/api/node-enrollment"), { headers: cliH })).json()) as {
      hub_keys: { public_key: string }[];
    };
    expect(enr.hub_keys).toHaveLength(1);

    const stateDir = tmp();
    const nodeFake = fakeInstances("pi");
    const nodeCfg = {
      ...common,
      mode: "node",
      name: "pi",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "",
      roots: [tmp()],
      hosts: [],
      node: {
        tls: { stateDir, names: ["localhost", "127.0.0.1"] },
        auth: { hubKeys: [enr.hub_keys[0].public_key], secretHashes: [] },
      },
    } as unknown as Config;
    const node = await quiet(() =>
      startNode(nodeCfg, {
        driver: fakeDriver(nodeCfg, nodeFake.svc),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      }),
    );
    stoppers.push(() => {
      node.stop();
    });
    const fp = certFingerprint(readFileSync(path.join(stateDir, "node-cert.pem"), "utf8"));

    const add = await quiet(() =>
      fetch(hubUrl("/cli/api/hosts"), {
        method: "POST",
        headers: cliH,
        body: JSON.stringify({ id: "pi", url: `https://localhost:${node.port}`, fingerprint: fp }),
      }),
    );
    expect(add.status).toBe(201);

    const cookie = await mintSessionCookie(hubCfg, user, Date.now() + 3600_000);
    const list = await fetch(hubUrl("/api/hosts/pi/instances"), { headers: { cookie } });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject([{ name: "pi-one" }]);
  });
});

describe("update end to end", () => {
  const recorder = (from: string) => {
    const releases: (string | undefined)[] = [];
    const update = {
      run: (release?: string): Promise<UpdateReport> => (
        releases.push(release),
        Promise.resolve({ status: "restarting", from, to: "9.9.9", clients: [] })
      ),
    };
    return { releases, update };
  };

  test("POST /cli/api/hosts/<node>/update reaches the node updater over the Hub-Proof path, and local reaches the hub's", async () => {
    const hubUp = recorder("hub-old");
    const nodeUp = recorder("node-old");
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      cliAuth: { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" },
      hosts: [],
    } as unknown as Config;
    const cliVerify = () =>
      Promise.resolve({
        sub: "u1",
        name: "Ann",
        preferred_username: "kir",
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc, { updater: () => hubUp.update }),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        cliVerify,
      }),
    );
    stoppers.push(() => {
      hub.stop();
    });
    const cliH = { authorization: "Bearer cli-token", "content-type": "application/json" };
    const hubUrl = (route: string) => `http://127.0.0.1:${hub.port}${route}`;
    const enr = (await (await fetch(hubUrl("/cli/api/node-enrollment"), { headers: cliH })).json()) as {
      hub_keys: { public_key: string }[];
    };

    const stateDir = tmp();
    const nodeCfg = {
      ...common,
      mode: "node",
      name: "pi",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "",
      roots: [tmp()],
      hosts: [],
      node: {
        tls: { stateDir, names: ["localhost", "127.0.0.1"] },
        auth: { hubKeys: [enr.hub_keys[0].public_key], secretHashes: [] },
      },
    } as unknown as Config;
    const node = await quiet(() =>
      startNode(nodeCfg, {
        driver: fakeDriver(nodeCfg, fakeInstances("pi").svc, { updater: () => nodeUp.update }),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      }),
    );
    stoppers.push(() => {
      node.stop();
    });
    const fp = certFingerprint(readFileSync(path.join(stateDir, "node-cert.pem"), "utf8"));
    const add = await quiet(() =>
      fetch(hubUrl("/cli/api/hosts"), {
        method: "POST",
        headers: cliH,
        body: JSON.stringify({ id: "pi", url: `https://localhost:${node.port}`, fingerprint: fp }),
      }),
    );
    expect(add.status).toBe(201);

    const response = await quiet(() =>
      fetch(hubUrl("/cli/api/hosts/pi/update"), {
        method: "POST",
        headers: cliH,
        body: JSON.stringify({ release: "v9.9.9", evil: 1 }),
      }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "restarting", from: "node-old", to: "9.9.9", clients: [] });
    expect(nodeUp.releases).toEqual(["v9.9.9"]);

    const piNode = (await (await fetch(hubUrl("/cli/api/hosts/pi/node"), { headers: cliH })).json()) as {
      clients: unknown;
    };
    expect(piNode).toMatchObject({ ok: true, name: "pi", version: VERSION, clone: false });
    expect(Array.isArray(piNode.clients)).toBe(true);

    const local = await quiet(() =>
      fetch(hubUrl("/cli/api/hosts/local/update"), { method: "POST", headers: cliH, body: "{}" }),
    );
    expect(local.status).toBe(202);
    expect(hubUp.releases).toEqual([undefined]);
    expect(nodeUp.releases).toEqual(["v9.9.9"]);
  });
});

describe("a slow update end to end", () => {
  test("a node update that is silent past the idle limit still reaches the CLI through the hub", async () => {
    // A short server-wide idle limit stands in for Bun's 10 s default, so the test takes seconds, not minutes.
    const limits = { idleTimeout: 1, updateIdleTimeout: 30 };
    const sec = generateSecret();
    const slow = {
      run: async (): Promise<UpdateReport> => (
        await Bun.sleep(9_000),
        { status: "up-to-date", from: "1", clients: [] }
      ),
    };
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      cliAuth: { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" },
      hosts: [],
    } as unknown as Config;
    const cliVerify = () =>
      Promise.resolve({
        sub: "u1",
        name: "Ann",
        preferred_username: "kir",
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc, { updater: () => slow }),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        cliVerify,
        limits,
      }),
    );
    stoppers.push(() => {
      hub.stop();
    });
    const cliH = { authorization: "Bearer cli-token", "content-type": "application/json" };
    const hubUrl = (route: string) => `http://127.0.0.1:${hub.port}${route}`;
    const enr = (await (await fetch(hubUrl("/cli/api/node-enrollment"), { headers: cliH })).json()) as {
      hub_keys: { public_key: string }[];
    };
    const stateDir = tmp();
    const nodeCfg = {
      ...common,
      mode: "node",
      name: "pi",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "",
      roots: [tmp()],
      hosts: [],
      node: {
        tls: { stateDir, names: ["localhost", "127.0.0.1"] },
        auth: { hubKeys: [enr.hub_keys[0].public_key], secretHashes: [sec.sha256] },
      },
    } as unknown as Config;
    const node = await quiet(() =>
      startNode(nodeCfg, {
        driver: fakeDriver(nodeCfg, fakeInstances("pi").svc, { updater: () => slow }),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        limits,
      }),
    );
    stoppers.push(() => {
      node.stop();
    });
    const fp = certFingerprint(readFileSync(path.join(stateDir, "node-cert.pem"), "utf8"));
    await quiet(() =>
      fetch(hubUrl("/cli/api/hosts"), {
        method: "POST",
        headers: cliH,
        body: JSON.stringify({ id: "pi", url: `https://localhost:${node.port}`, fingerprint: fp }),
      }),
    );

    const certPem = readFileSync(path.join(stateDir, "node-cert.pem"), "utf8");
    // A fresh TLS connection straight to the node: this is the request Bun closes without the longer update limit.
    const direct = fetch(`https://localhost:${node.port}/api/update`, {
      method: "POST",
      headers: { authorization: `Bearer ${sec.secret}`, "content-type": "application/json" },
      body: "{}",
      tls: { ca: certPem },
    } as RequestInit).then(
      (response) => response.status,
      (error: unknown) => (error as Error).message,
    );
    const [remote, local, straight] = await quiet(() =>
      Promise.all([
        ...["pi", "local"].map((host) =>
          fetch(hubUrl(`/cli/api/hosts/${host}/update`), { method: "POST", headers: cliH, body: "{}" }).then(
            (response) => response.status,
          ),
        ),
        direct,
      ]),
    );
    expect([remote, local, straight]).toEqual([200, 200, 200]);
  }, 30_000);
});

describe("hub stop and the beat loop", () => {
  test("a hub stop with a sessions stream still open leaves no beat or watch timer", async () => {
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      hosts: [],
    } as unknown as Config;
    const timers = fakeTimers();
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        watchTimers: timers,
      }),
    );
    let stopped = false;
    stoppers.push(() => {
      if (!stopped) hub.stop();
    });
    const cookie = await mintSessionCookie(hubCfg, user, Date.now() + 3600_000);
    const abort = new AbortController();
    const response = await fetch(`http://127.0.0.1:${hub.port}/api/sessions/events`, {
      headers: { cookie },
      signal: abort.signal,
    });
    for await (const event of readSse(defined(response.body))) if (event.event === "snapshot") break;
    // The open stream started the beat loop (20 s) and the local watch flag (60 s).
    expect(timers.pending()).toBe(2);
    hub.stop();
    stopped = true;
    expect(timers.pending()).toBe(0);
    abort.abort();
  });
});

describe("hub key log line", () => {
  test("startHub logs the public key that node-enrollment returns", async () => {
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      cliAuth: { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" },
      hosts: [],
    } as unknown as Config;
    const cliVerify = () =>
      Promise.resolve({
        sub: "u1",
        name: "Ann",
        preferred_username: "kir",
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    const lines: string[] = [];
    const log = console.log;
    console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
    let hub: Awaited<ReturnType<typeof startHub>>;

    try {
      hub = await startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        cliVerify,
      });
    } finally {
      console.log = log;
    }

    stoppers.push(() => {
      hub.stop();
    });
    const keyLine = defined(
      lines.map((line) => /^hub key ([0-9a-f]{16}) public_key=([A-Za-z0-9_-]+)$/.exec(line)).find(Boolean),
    );
    const enr = (await (
      await fetch(`http://127.0.0.1:${hub.port}/cli/api/node-enrollment`, {
        headers: { authorization: "Bearer cli-token" },
      })
    ).json()) as { hub_keys: { public_key: string }[] };
    expect(enr.hub_keys[0].public_key).toBe(keyLine[2]);
  });
});

describe("entry points", () => {
  test("startNode rejects without TLS names", async () => {
    // These drivers have the real instances and the real runner. An empty unit folder of their own keeps the daemon
    // unit refresh away from the units of the machine, also if a start gets that far.
    const base = {
      ...common,
      unitDir: tmp(),
      mode: "node",
      name: "x",
      port: 0,
      host: "127.0.0.1",
      roots: ["/x"],
      hosts: [],
    };
    await rejectsWith(
      startNode({ ...base } as unknown as Config, { driver: testDriver(base as unknown as Config) }),
      /tls/i,
    );
    await rejectsWith(
      startNode(
        {
          ...base,
          node: { tls: { stateDir: tmp(), names: [] }, auth: { hubKeys: [], secretHashes: ["a".repeat(64)] } },
        } as unknown as Config,
        { driver: testDriver(base as unknown as Config) },
      ),
      /names/,
    );
  });

  test("startNode reuses its certificate and logs the fingerprint", async () => {
    const stateDir = tmp();
    const cfg = {
      ...common,
      mode: "node",
      name: "x",
      port: 0,
      host: "127.0.0.1",
      roots: ["/x"],
      hosts: [],
      node: { tls: { stateDir, names: ["localhost"] }, auth: { hubKeys: [], secretHashes: ["a".repeat(64)] } },
    } as unknown as Config;
    const lines: string[] = [];
    const log = console.log;
    console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
    let first, second;

    try {
      first = await startNode(cfg, {
        driver: fakeDriver(cfg, fakeInstances("x").svc),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      });
      first.stop();
      second = await startNode(cfg, {
        driver: fakeDriver(cfg, fakeInstances("x").svc),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      });
      second.stop();
    } finally {
      console.log = log;
    }

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(lines.filter((line) => line === `node certificate fingerprint sha256:${first.fingerprint}`).length).toBe(2);
  });

  test("`index.ts gen-secret` prints a secret and the matching sha256", () => {
    const result = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, "../src/index.ts"), "gen-secret"]);
    expect(result.exitCode).toBe(0);
    const out = result.stdout.toString();
    const secret = /^secret: ([0-9a-f]{64})$/m.exec(out)?.[1];
    const sha = /^sha256: ([0-9a-f]{64})$/m.exec(out)?.[1];
    expect(hashSecret(defined(secret))).toBe(defined(sha));
  });
});

describe("one updater per process", () => {
  const spy = () => {
    const calls: UpdateHooks[] = [];
    const updater = (hooks: UpdateHooks) => (
      calls.push(hooks),
      { run: (): Promise<UpdateReport> => Promise.resolve({ status: "up-to-date", from: VERSION, clients: [] }) }
    );
    return { calls, updater };
  };

  test("startNode builds its updater once, with the hooks of the node events", async () => {
    const stateDir = tmp();
    const cfg = {
      ...common,
      mode: "node",
      name: "x",
      port: 0,
      host: "127.0.0.1",
      roots: ["/x"],
      hosts: [],
      node: { tls: { stateDir, names: ["localhost"] }, auth: { hubKeys: [], secretHashes: ["a".repeat(64)] } },
    } as unknown as Config;
    const events = new NodeStreamState(newNodeBus());
    const seen: unknown[] = [];
    onNodeEvent(events.bus, (event) => void seen.push(event));
    const up = spy();
    const node = await quiet(() =>
      startNode(cfg, {
        driver: fakeDriver(cfg, fakeInstances("x").svc, { updater: up.updater }),
        events,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      }),
    );
    stoppers.push(() => {
      node.stop();
    });
    expect(up.calls).toHaveLength(1);
    up.calls[0].onStep?.({ step: "downloading" });
    expect(seen).toContainEqual({ type: "step", step: "downloading" });
  });

  test("startHub builds its updater once, with the hooks of the host local", async () => {
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      hosts: [],
    } as unknown as Config;
    const up = spy();
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc, { updater: up.updater }),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      }),
    );
    stoppers.push(() => {
      hub.stop();
    });
    expect(up.calls).toHaveLength(1);
    up.calls[0].onLog?.("a line of the hub update");
    const cookie = await mintSessionCookie(hubCfg, user, Date.now() + 3600_000);
    const ac = new AbortController();
    const res = await quiet(() =>
      fetch(`http://127.0.0.1:${hub.port}/api/events`, { headers: { cookie }, signal: ac.signal }),
    );
    expect(res.status).toBe(200);
    let snapshot: EvData | undefined;

    for await (const event of readSse(defined(res.body))) {
      if (event.event === "snapshot") {
        snapshot = JSON.parse(event.data) as EvData;
        break;
      }
    }

    ac.abort();
    expect(defined(defined(snapshot).logs).local.map((entry) => entry.line)).toEqual(["a line of the hub update"]);
  });
});

describe("the daemon unit refresh at the start", () => {
  /** Fake instances with a refresh that counts its calls. `hang` keeps the refresh open until `release`. */
  function refreshing(tag: string, hang = false) {
    const state = { calls: 0, release: () => {} };
    const held = new Promise<void>((resolve) => {
      state.release = resolve;
    });

    const svc = {
      ...fakeInstances(tag).svc,
      refreshDaemonUnits: () => {
        state.calls++;
        return hang ? held : Promise.resolve();
      },
    } as unknown as Instances;

    return { state, svc };
  }

  const nodeCfg = () =>
    ({
      ...common,
      mode: "node",
      name: "x",
      port: 0,
      host: "127.0.0.1",
      roots: ["/x"],
      hosts: [],
      node: { tls: { stateDir: tmp(), names: ["localhost"] }, auth: { hubKeys: [], secretHashes: ["a".repeat(64)] } },
    }) as unknown as Config;

  const hubCfg = () =>
    ({
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      hosts: [],
    }) as unknown as Config;

  const startNodeWith = (svc: Instances) => {
    const cfg = nodeCfg();
    return quiet(() =>
      startNode(cfg, { driver: fakeDriver(cfg, svc), sshDir: path.join(tmp(), "ssh"), deploySkill: noSkill }),
    );
  };

  const startHubWith = (svc: Instances) => {
    const cfg = hubCfg();
    return quiet(() =>
      startHub(cfg, {
        driver: fakeDriver(cfg, svc),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
      }),
    );
  };

  /** Lets the background refresh run. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  test("startNode refreshes the daemon units of its instances once", async () => {
    const fake = refreshing("x");
    const node = await startNodeWith(fake.svc);
    stoppers.push(() => {
      node.stop();
    });
    await tick();
    expect(fake.state.calls).toBe(1);
  });

  test("startHub refreshes the daemon units of its instances once", async () => {
    const fake = refreshing("hub");
    const hub = await startHubWith(fake.svc);
    stoppers.push(() => {
      hub.stop();
    });
    await tick();
    expect(fake.state.calls).toBe(1);
  });

  test("a refresh that never ends does not delay the start of a node or a hub", async () => {
    const nodeFake = refreshing("x", true);
    const node = await startNodeWith(nodeFake.svc);
    const hubFake = refreshing("hub", true);
    const hub = await startHubWith(hubFake.svc);
    stoppers.push(() => {
      node.stop();
      hub.stop();
      nodeFake.state.release();
      hubFake.state.release();
    });
    await tick();
    expect(nodeFake.state.calls).toBe(1);
    expect(hubFake.state.calls).toBe(1);
  });

  test("a refresh that fails is one error line and does not stop the start of a node", async () => {
    const svc = {
      ...fakeInstances("x").svc,
      refreshDaemonUnits: () => Promise.reject(new Error("units broke")),
    } as unknown as Instances;
    const errors: string[] = [];
    const error = console.error;
    console.error = (...parts: unknown[]) => void errors.push(parts.join(" "));
    let node: Awaited<ReturnType<typeof startNodeWith>>;

    try {
      node = await startNodeWith(svc);
      await tick();
    } finally {
      console.error = error;
    }

    stoppers.push(() => {
      node.stop();
    });
    expect(node.port).toBeGreaterThan(0);
    expect(errors.filter((line) => line.includes("units broke"))).toHaveLength(1);
  });
});

describe("node events end to end", () => {
  interface Ev {
    event: string;
    data: EvData;
  }
  const within = <Result>(promise: Promise<Result>, ms: number, what: string): Promise<Result> =>
    Promise.race([
      promise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => {
          reject(new Error(`timed out waiting for ${what}`));
        }, ms).unref(),
      ),
    ]);

  /** True when the presence list of a snapshot holds the node online. */
  const nasOnline = (data: EvData) =>
    (data.presence ?? []).some((entry) => entry.host === "nas" && entry.status === "online");

  /** Reads the hub event stream with a session cookie. Every event is kept; `until` waits (with a timeout) for one that matches. */
  async function subscribe(url: string, cookie: string) {
    const abort = new AbortController();

    const res = await within(
      fetch(url, { headers: { cookie }, signal: abort.signal }),
      5_000,
      "the event stream to open",
    );

    expect(res.status).toBe(200);
    const seen: Ev[] = [];
    const waiters = new Set<() => void>();

    void (async () => {
      try {
        for await (const event of readSse(defined(res.body))) {
          seen.push({ event: event.event, data: JSON.parse(event.data) as EvData });
          for (const waiter of [...waiters]) waiter();
        }
      } catch {
        // the stream ended or was aborted
      }
    })();

    const until = (predicate: (event: Ev) => boolean, what: string, ms = 8_000): Promise<Ev> =>
      within(
        new Promise<Ev>((resolve) => {
          const check = () => {
            const hit = seen.find(predicate);

            if (hit) {
              waiters.delete(check);
              resolve(hit);
            }
          };

          waiters.add(check);
          check();
        }),
        ms,
        `${what}; saw ${JSON.stringify(seen.map((item) => [item.event, item.data.host ?? item.data.status ?? item.data.line]))}`,
      );

    const close = () => {
      abort.abort();
    };

    stoppers.push(close);
    return { seen, until, close };
  }

  type Sub = Awaited<ReturnType<typeof subscribe>>;

  async function world() {
    const events = new NodeStreamState(newNodeBus());
    const hooks = events.hooks();
    const gates = {
      mid: Promise.withResolvers<undefined>(),
      finish: Promise.withResolvers<undefined>(),
      midReached: Promise.withResolvers<undefined>(),
    };
    const update = {
      run: async (): Promise<UpdateReport> => {
        hooks.onStep({ step: "downloading", to: "9.9.9" });
        hooks.onLog("fetching release");
        hooks.onStep({ step: "verifying" });
        hooks.onLog("checksum ok");
        hooks.onStep({ step: "installing" });
        gates.midReached.resolve(undefined);
        await gates.mid.promise;
        hooks.onLog("unit replaced");
        await gates.finish.promise;
        hooks.onStep({ step: "up-to-date" });
        return { status: "up-to-date", from: VERSION, clients: [] };
      },
    };
    const sec = generateSecret();
    const stateDir = tmp();
    const nodeCfg = (port: number) =>
      ({
        ...common,
        mode: "node",
        name: "pi",
        port,
        host: "127.0.0.1",
        publicUrl: "",
        roots: [tmp()],
        hosts: [],
        node: {
          tls: { stateDir, names: ["localhost", "127.0.0.1"] },
          auth: { hubKeys: [], secretHashes: [sec.sha256] },
        },
      }) as unknown as Config;
    let node = await quiet(() =>
      startNode(nodeCfg(0), {
        driver: fakeDriver(nodeCfg(0), fakeInstances("pi").svc, { updater: () => update }),
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        events,
      }),
    );
    stoppers.push(() => {
      node.stop();
    });
    const port = node.port;
    const certPem = readFileSync(path.join(stateDir, "node-cert.pem"), "utf8");
    const hubCfg = {
      ...common,
      mode: "hub",
      stateDir: tmp(),
      name: "hub",
      port: 0,
      host: "127.0.0.1",
      publicUrl: "https://rc.example.com",
      roots: [tmp()],
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
      hosts: [
        {
          id: "nas",
          name: "NAS",
          url: `https://localhost:${port}`,
          ca: certPem,
          auth: { type: "secret", secret: sec.secret },
        },
      ],
    } as unknown as Config;
    // Short reconnect waits stand in for the real 1 to 30 seconds.
    const watcher = { sleep: (ms: number) => Bun.sleep(Math.min(ms, 20)), random: () => 0 };
    const hub = await quiet(() =>
      startHub(hubCfg, {
        driver: fakeDriver(hubCfg, fakeInstances("hub").svc),
        oidc: stubOidc,
        sshDir: path.join(tmp(), "ssh"),
        deploySkill: noSkill,
        watcher,
      }),
    );
    stoppers.push(() => {
      hub.stop();
    });
    const cookie = await mintSessionCookie(hubCfg, user, Date.now() + 3600_000);
    const hubUrl = (route: string) => `http://127.0.0.1:${hub.port}${route}`;

    const sub = async () => {
      const subscriber = await subscribe(hubUrl("/api/events"), cookie);
      await subscriber.until((event) => event.event === "snapshot", "the snapshot");
      return subscriber;
    };

    const startUpdate = () =>
      fetch(hubUrl("/api/hosts/nas/update"), {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });

    const restartNode = async () => {
      node = await quiet(() =>
        startNode(nodeCfg(port), {
          driver: fakeDriver(nodeCfg(port), fakeInstances("pi").svc, { updater: () => update }),
          sshDir: path.join(tmp(), "ssh"),
          deploySkill: noSkill,
          events,
        }),
      );
    };

    return { events, gates, node: () => node, hubUrl, sub, startUpdate, restartNode, cookie };
  }

  const online = (item: Ev) => item.event === "presence" && item.data.host === "nas" && item.data.status === "online";
  const stepOf = (step: string) => (item: Ev) =>
    item.event === "update" && item.data.host === "nas" && item.data.step === step;
  const logOf = (line: string) => (item: Ev) =>
    item.event === "log" && item.data.host === "nas" && item.data.line === line;

  test("both subscribers see the steps, the lines and the final status of a node update", async () => {
    const harness = await world();
    const first = await harness.sub();
    const second = await harness.sub();
    // The watcher may still be connecting: wait until the hub reports the node online before the update starts.
    const ready = (subscriber: Sub) => subscriber.seen.some(online) || nasOnline(subscriber.seen[0].data);
    for (const subscriber of [first, second]) if (!ready(subscriber)) await subscriber.until(online, "nas online");

    // The updater pauses after "installing", like a real one that takes seconds: the steps are seen while the update runs.
    const response = harness.startUpdate();
    await within(harness.gates.midReached.promise, 10_000, "the fake updater to reach its pause");

    for (const subscriber of [first, second]) {
      await subscriber.until(stepOf("downloading"), "the downloading step");
      await subscriber.until(stepOf("verifying"), "the verifying step");
      await subscriber.until(stepOf("installing"), "the installing step");
      await subscriber.until(logOf("fetching release"), "the first line");
      await subscriber.until(logOf("checksum ok"), "the second line");
    }

    harness.gates.mid.resolve(undefined);
    harness.gates.finish.resolve(undefined);
    expect((await within(response, 10_000, "the update response")).status).toBe(200);

    for (const subscriber of [first, second]) {
      const last = await subscriber.until(
        (item) => item.event === "update" && item.data.host === "nas" && item.data.status === "up-to-date",
        "the final status",
      );
      expect(last.data.status).toBe("up-to-date");
      const steps = subscriber.seen
        .filter((item) => item.event === "update" && item.data.host === "nas" && item.data.step)
        .map((item) => item.data.step);
      expect(steps.indexOf("downloading")).toBeLessThan(steps.indexOf("verifying"));
      expect(steps.indexOf("verifying")).toBeLessThan(steps.indexOf("installing"));
    }
  }, 30_000);

  test("both subscribers see the node go offline and come back online", async () => {
    const harness = await world();
    const first = await harness.sub();
    const second = await harness.sub();
    const isOnline = (subscriber: Sub) => nasOnline(subscriber.seen[0].data) || subscriber.seen.some(online);
    for (const subscriber of [first, second]) if (!isOnline(subscriber)) await subscriber.until(online, "nas online");

    const mark = [first.seen.length, second.seen.length];
    harness.node().stop();
    const offline = (item: Ev) =>
      item.event === "presence" && item.data.host === "nas" && item.data.status === "offline";
    await first.until((item) => offline(item), "nas offline (first subscriber)");
    await second.until((item) => offline(item), "nas offline (second subscriber)");
    expect(mark[0]).toBeGreaterThan(0);

    await harness.restartNode();
    const back = (subscriber: Sub, from: number) =>
      subscriber.until(
        (item) => online(item) && subscriber.seen.indexOf(item) > subscriber.seen.findIndex(offline),
        `nas online again after ${from}`,
        15_000,
      );
    await back(first, mark[0]);
    await back(second, mark[1]);
  }, 40_000);

  test("a subscriber that joins in the middle of an update gets the step and the lines so far", async () => {
    const harness = await world();
    const early = await harness.sub();
    if (!nasOnline(early.seen[0].data)) await early.until(online, "nas online");

    const response = harness.startUpdate();
    await within(harness.gates.midReached.promise, 10_000, "the fake updater to reach its pause");
    // The hub copies node events with a small delay: wait until it holds the last line before the late subscriber joins.
    await early.until(logOf("checksum ok"), "the hub to hold the lines");
    await early.until(stepOf("installing"), "the hub to hold the installing step");

    const late = await harness.sub();
    const snap = late.seen[0].data;
    const entry = snap.updates?.find((update) => update.host === "nas");
    expect(entry).toMatchObject({ host: "nas", status: "running", step: "installing" });
    expect(defined(snap.logs).nas.map((item) => item.line)).toEqual(["fetching release", "checksum ok"]);

    harness.gates.mid.resolve(undefined);
    harness.gates.finish.resolve(undefined);
    expect((await within(response, 10_000, "the update response")).status).toBe(200);
    await late.until(logOf("unit replaced"), "a line after the join");
    await late.until(
      (item) => item.event === "update" && item.data.host === "nas" && item.data.status === "up-to-date",
      "the final status",
    );
  }, 30_000);
});
