import type { Hono, MiddlewareHandler } from "hono";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OidcClient } from "../../src/auth/oidc";
import type { Config } from "../../src/config/parse";
import { assembleHub, hubLifecycle, loadHub } from "../../src/dependency-injection/hub";
import { NodeWatcherFleet } from "../../src/hosts/NodeWatcherFleet";
import type { Instances } from "../../src/instances";
import { DEFAULT_ROLES } from "../../src/roles";
import type { NodeSshOptions } from "../../src/ssh/node/types";
import type { UpdateHooks } from "../../src/updates";
import { UpdateRecord } from "../../src/updates/UpdateRecord";
import { fakeLinuxSsh } from "../fakessh";
import { fakeTimers } from "../faketimers";
import { defined, noSkill, rejectsWith } from "../support";
import { testDriver } from "../testdriver";

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "rc-hubwiring-")));
const oidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve({ sub: "u1", name: "Ann" }),
};

const config = () =>
  ({
    mode: "hub",
    scope: "system",
    unitDir: "/x",
    serviceUser: "root",
    serviceHome: "/root",
    servicePath: "/bin",
    claudeBin: "/bin/claude",
    claudeRcArgs: [],
    namePrefix: "",
    stateDir: tmp(),
    name: "hub",
    port: 0,
    host: "127.0.0.1",
    publicUrl: "https://rc.example.com",
    roots: [tmp()],
    hosts: [],
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
      roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
    },
  }) as unknown as Config;

test("assembleHub starts nothing, and the start does not wait for the release lookup", async () => {
  let reads = 0;
  // With `claudeHome`, a started session index reads the list and arms its timers.
  const instances = {
    list: () => (reads++, Promise.resolve([])),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
    trustFilter: () => Promise.resolve(() => false),
  } as Partial<Instances> as Instances;
  const cfg = config();
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const driver = testDriver(cfg, { instances: () => instances, identityFor: undefined });
  const loaded = await loadHub(cfg, { driver, oidc, sshDir: path.join(tmp(), "ssh"), deploySkill: noSkill });
  const timeout = spyOn(globalThis, "setTimeout");
  const interval = spyOn(globalThis, "setInterval");
  const serve = spyOn(Bun, "serve");
  // The release lookup takes `fetch` when it is made, so the spy comes before the assembly. It never answers.
  const never = Object.assign(() => new Promise<Response>(() => {}), { preconnect: () => {} });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(never);
  // The test hub has no nodes, so only the call shows that the watchers started.
  const watchers = spyOn(NodeWatcherFleet.prototype, "start");

  try {
    const parts = assembleHub(loaded);

    expect(timeout).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(watchers).not.toHaveBeenCalled();
    await Bun.sleep(10);
    expect(reads).toBe(0);
    await parts.lifecycle.start();
    await Bun.sleep(10);
    expect(reads).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalled();
    expect(watchers).toHaveBeenCalledTimes(1);
    parts.lifecycle.stop();
  } finally {
    for (const spy of [timeout, interval, serve, fetchSpy, watchers, log, warn]) spy.mockRestore();
  }
});

test("a trusted-network hub says so at the start and admits a trusted peer as admin", async () => {
  const cfg = {
    ...config(),
    publicUrl: "http://127.0.0.1:8080",
    port: 8080,
    userAuth: { mode: "trusted-network", trustedPeers: ["127.0.0.0/8"] },
  } as Config;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  try {
    const driver = testDriver(cfg, { identityFor: undefined });
    const loaded = await loadHub(cfg, {
      driver,
      peer: () => "127.0.0.1",
      sshDir: path.join(tmp(), "ssh"),
      deploySkill: noSkill,
    });
    expect(warn.mock.calls.flat().join("\n")).toContain('user_auth.mode = "trusted-network": no login');
    const parts = assembleHub(loaded);
    const response = await parts.app.request("http://127.0.0.1:8080/api/me", { headers: { host: "127.0.0.1:8080" } });
    expect(await response.json()).toMatchObject({ role: "admin", noLogin: true });
    // The CLI logs in to nothing and passes the same gate, with no token.
    const host = { host: "127.0.0.1:8080" };
    const config = await parts.app.request("http://127.0.0.1:8080/cli/config", { headers: host });
    expect(await config.json()).toEqual({
      login: "trusted-network",
      approver: { api: 1, sshDevice: true, sudoDevices: true },
    });
    const cliMe = await parts.app.request("http://127.0.0.1:8080/cli/api/me", { headers: host });
    expect(await cliMe.json()).toMatchObject({ sub: "trusted-network", role: "admin" });
    const forwarded = await parts.app.request("http://127.0.0.1:8080/cli/api/me", {
      headers: { ...host, "x-forwarded-for": "203.0.113.9" },
    });
    expect(forwarded.status).toBe(403);
    expect(((await forwarded.json()) as { error: string }).error).toContain("came through a proxy");
  } finally {
    for (const spy of [log, warn]) spy.mockRestore();
  }
});

test("a hub update that restarted the hub is settled into the history while the hub loads", async () => {
  const cfg = config();
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});

  try {
    const before = await UpdateRecord.load({ stateDir: cfg.stateDir });
    await before.set({
      host: "local",
      startedAt: "2026-01-01T00:00:00.000Z",
      startedBy: "kir",
      from: "0.0.1",
      status: "running",
    });
    const driver = testDriver(cfg, { identityFor: undefined });
    const loaded = await loadHub(cfg, { driver });
    await Bun.sleep(20);

    expect(loaded.history?.list().local).toHaveLength(1);
  } finally {
    for (const spy of [log, warn, error]) spy.mockRestore();
  }
});

// A configuration that the hub refuses must stop the start before the hub writes its update record.
for (const [what, change, withIdentity, message] of [
  ["no user_auth", { userAuth: undefined }, false, "hub configuration has no user_auth"],
  ["a cloner without a trust step", {}, true, "cannot trust a cloned folder"],
] as const) {
  test(`a refused start (${what}) leaves a running update as it was`, async () => {
    const cfg = { ...config(), ...change };
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const before = await UpdateRecord.load({ stateDir: cfg.stateDir });
      await before.set({
        host: "local",
        startedAt: "2026-01-01T00:00:00.000Z",
        startedBy: "kir",
        from: "0.0.1",
        status: "running",
      });
      const instances = {} as Partial<Instances> as Instances;
      const identityFor = withIdentity ? () => Promise.resolve({ home: "/root", path: "/usr/bin" }) : undefined;
      const driver = testDriver(cfg, { instances: () => instances, identityFor });
      const start = async () =>
        assembleHub(await loadHub(cfg, { driver, oidc, sshDir: path.join(tmp(), "ssh"), deploySkill: noSkill }));

      await rejectsWith(start(), message);
      const after = await UpdateRecord.load({ stateDir: cfg.stateDir });
      expect(after.list().map((entry) => entry.status)).toEqual(["running"]);
    } finally {
      for (const spy of [log, warn]) spy.mockRestore();
    }
  });
}

test("the hub stops its parts in the stated order", async () => {
  const started: string[] = [];
  const stopped: string[] = [];
  const part = (name: string) => ({ start: () => {}, stop: () => void stopped.push(name) });
  const lifecycle = hubLifecycle({
    sessionIndex: part("sessionIndex"),
    instanceFeed: part("instanceFeed"),
    watchers: part("watchers"),
    releaseLookup: () => Promise.resolve(),
    localSsh: { start: () => Promise.resolve(), stop: () => Promise.resolve(void stopped.push("localSsh")) },
    daemonRefresh: () => Promise.resolve(),
    announceLocal: () => {},
    hubSsh: part("hubSsh"),
    hubSudo: { start: () => Promise.resolve(), stop: () => void stopped.push("hubSudo") },
    offRecord: () => void stopped.push("offRecord"),
    offBus: () => void stopped.push("offBus"),
    stopping: { abort: () => void stopped.push("stopping") },
    beatLoop: part("beatLoop"),
    processTrees: part("processTrees"),
    processWatches: part("processWatches"),
    sessionsStore: part("sessionsStore"),
    update: {
      background: { start: () => void started.push("updateChecks"), stop: () => void stopped.push("updateChecks") },
    },
  });

  await lifecycle.start();
  expect(started).toEqual(["updateChecks"]);
  lifecycle.stop();
  await Bun.sleep(0);

  // The SSH of the host `local` stops after the daemon refresh, so it comes last here.
  expect(stopped).toEqual([
    "hubSsh",
    "hubSudo",
    "offRecord",
    "updateChecks",
    "stopping",
    "watchers",
    "beatLoop",
    "processTrees",
    "processWatches",
    "instanceFeed",
    "sessionIndex",
    "sessionsStore",
    "offBus",
    "localSsh",
  ]);
});

/** A hub whose driver hands out the sink of its local SSH wiring and the hooks of its updater. */
async function localHub() {
  const cfg = config();
  const seen: { events?: NodeSshOptions["events"]; hooks?: UpdateHooks } = {};
  const instances = {
    list: () => Promise.resolve([]),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
    trustFilter: () => Promise.resolve(() => false),
  } as Partial<Instances> as Instances;
  const driver = testDriver(cfg, {
    instances: () => instances,
    identityFor: undefined,
    ssh: (options) => {
      seen.events = options.events;
      return fakeLinuxSsh(options);
    },
    updater: (hooks) => {
      seen.hooks = hooks;
      return { run: () => Promise.reject(new Error("no update in this test")) };
    },
  });
  const loaded = await loadHub(cfg, { driver, oidc, sshDir: path.join(tmp(), "ssh"), deploySkill: noSkill });
  const steps: [string, unknown][] = [];
  const parts = assembleHub(loaded, { writeStep: (host, value) => void steps.push([host, value]) });

  return { parts, seen, steps };
}

test("a local ssh.request reaches the SSH service with the host local", async () => {
  const { parts, seen } = await localHub();
  const received: [string, string][] = [];
  const service = defined(parts.hubSsh).service;
  const onNodeEvent = spyOn(service, "onNodeEvent").mockImplementation(
    (host, name) => void received.push([host, name]),
  );

  defined(seen.events).publish("ssh.request", { requestId: "r1", instanceId: "i1", targetId: "t1" });

  expect(received).toEqual([["local", "ssh.request"]]);
  onNodeEvent.mockRestore();
});

test("a scan of the local session index sets the local list in the sessions store", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(() => new Promise<Response>(() => {}), { preconnect: () => {} }),
  );

  try {
    const { parts } = await localHub();
    const hosts: string[] = [];
    const set = spyOn(parts.sessionsStore, "set").mockImplementation((host) => void hosts.push(host));
    await parts.lifecycle.start();
    for (let step = 0; step < 100 && hosts.length === 0; step++) await Bun.sleep(5);
    parts.lifecycle.stop();
    set.mockRestore();

    expect(hosts[0]).toBe("local");
  } finally {
    for (const spy of [log, warn, fetchSpy]) spy.mockRestore();
  }
});

/** Reads a stream of `app` until its first event, so that the stream is open and subscribed. */
async function openStream(app: Hono, url: string): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await app.request(url);
  expect(response.status).toBe(200);
  const reader = defined(response.body).getReader();
  const decoder = new TextDecoder();
  let text = "";

  while (!text.includes("\n\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`${url} ended before its first event`);
    text += decoder.decode(value, { stream: true });
  }

  return reader;
}

test("hub stop() leaves no timer", async () => {
  const cfg = config();
  const timers = fakeTimers();
  const instances = {
    list: () => Promise.resolve([]),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
    trustFilter: () => Promise.resolve(() => false),
  } as Partial<Instances> as Instances;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  // The release lookup never answers.
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(() => new Promise<Response>(() => {}), { preconnect: () => {} }),
  );
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

  try {
    const driver = testDriver(cfg, { instances: () => instances, identityFor: undefined });
    const loaded = await loadHub(cfg, {
      driver,
      oidc,
      sshDir: path.join(tmp(), "ssh"),
      deploySkill: noSkill,
      // One fake clock for every timer option of the hub.
      watchTimers: timers,
      feedTimers: timers,
      streamTimers: timers,
      watcher: { sleep: (ms) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms)) },
    });

    const pass: MiddlewareHandler = async (context, next) => {
      context.set("user" as never, { sub: "u1", name: "Ann", username: "ann", role: "admin" } as never);
      await next();
    };

    const parts = assembleHub(loaded, { userAuth: { middleware: pass } });
    await parts.lifecycle.start();
    const beforeHubStream = timers.pending();
    readers.push(await openStream(parts.app, "/api/events"));
    // The keepalive of the hub stream runs on the fake clock too.
    expect(timers.pending()).toBe(beforeHubStream + 1);
    const tree = "host=local&instance=0123456789ab&session=11111111-2222-3333-4444-555555555555";
    for (const url of ["/api/sessions/events", "/api/instances/events", `/api/process-trees/events?${tree}`])
      readers.push(await openStream(parts.app, url));
    // The streams armed the keepalives, the beat loop, the watch windows and the polls.
    expect(timers.pending()).toBeGreaterThan(0);

    parts.lifecycle.stop();
    // A scan that still runs could arm a timer after the stop.
    await Bun.sleep(20);

    expect(timers.pending()).toBe(0);
  } finally {
    for (const reader of readers) await reader.cancel().catch(() => {});
    for (const spy of [log, warn, fetchSpy]) spy.mockRestore();
  }
});

test("a local update step reaches the step writer with the host local", async () => {
  const { seen, steps } = await localHub();

  defined(seen.hooks).onStep?.({ step: "downloading", to: "9.9.9" });

  expect(steps).toEqual([["local", { step: "downloading", to: "9.9.9" }]]);
});

test("the result of the authentik checks of the hub clears the warning of its own entry", async () => {
  const { seen, parts } = await localHub();
  const { record } = defined(parts.tracking);
  const base = { host: "local", startedAt: "2026-12-25T12:00:00.000Z", startedBy: "kir", from: "1.0.0" };
  await record.set({ ...base, status: "updated", warning: "authentik: waiting", authentikCheck: "c1" });

  defined(seen.hooks).onAuthentikCheck?.({ id: "c1" });
  // The record works through its changes in order, so this write ends after the one of the check.
  await record.setIf({ ...base, status: "updated" }, () => false);

  expect(record.list()).toEqual([{ ...base, status: "updated" }]);
});
