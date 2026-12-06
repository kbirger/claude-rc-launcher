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
import { UpdateRecord } from "../../src/updates/UpdateRecord";
import { noSkill, rejectsWith } from "../support";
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
    hubSudo: part("hubSudo"),
    offRecord: () => void stopped.push("offRecord"),
    offBus: () => void stopped.push("offBus"),
    stopping: { abort: () => void stopped.push("stopping") },
    beatLoop: part("beatLoop"),
    processTrees: part("processTrees"),
    processWatches: part("processWatches"),
    sessionWatch: part("sessionWatch"),
    sessionsStore: part("sessionsStore"),
  });

  await lifecycle.start();
  lifecycle.stop();
  await Bun.sleep(0);

  // The SSH of the host `local` stops after the daemon refresh, so it comes last here.
  expect(stopped).toEqual([
    "hubSsh",
    "hubSudo",
    "offRecord",
    "stopping",
    "watchers",
    "beatLoop",
    "processTrees",
    "processWatches",
    "instanceFeed",
    "sessionWatch",
    "sessionIndex",
    "sessionsStore",
    "offBus",
    "localSsh",
  ]);
});
