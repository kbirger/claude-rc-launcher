import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import type { Config, HostConfig } from "../../../src/config/parse";
import type { HostClient } from "../../../src/hosts/client";
import { HostRegistry } from "../../../src/hosts/HostRegistry";
import type { Instances } from "../../../src/instances/types";
import type { SessionIndex } from "../../../src/sessions/SessionIndex";
import { SessionsStore } from "../../../src/sessions/SessionsStore";
import { testHubBus } from "../../hubbus";
import { testHubApp } from "../../wiring";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

const cfgHost = (id: string): HostConfig => ({
  id,
  name: `name-${id}`,
  url: "https://x:1",
  ca: "PEM",
  auth: { type: "secret", secret: "s" },
});
const row = (id: string) => ({
  id,
  root: "/r",
  startedAt: "2026-01-01T00:00:00.000Z",
  lastActiveAt: "2026-01-01T00:00:00.000Z",
  remoteControl: false,
  instance: { id: "0123456789ab", name: "inst", path: "/p", state: "active" },
});
const list = (...ids: string[]) => ({ scannedAt: "2026-01-02T00:00:00.000Z", available: true, sessions: ids.map(row) });

const user = { sub: "u1", name: "Ann", username: "kir", role: "admin" };
const userAuth = {
  middleware: ((context, next) => (context.set("user" as never, user as never), next())) as MiddlewareHandler,
};
const cliAuth = ((context, next) => (context.set("user" as never, user as never), next())) as MiddlewareHandler;
const instances = { list: () => Promise.resolve([]) } as unknown as Instances;
const sessionIndex = { subscribe: () => () => {}, trigger: () => {} } as unknown as SessionIndex;
const cli = {
  issuer: "https://i",
  clientId: "c",
  auth: cliAuth,
  makeClient: (() => undefined) as never,
  enrollment: { hubKeys: [] },
};
const cfg = { name: "the-hub", hosts: [], roots: [], publicUrl: "https://rc.example.com" } as unknown as Config;
const noPresence = { list: () => [] };

/** A registry whose clients fail the test if anything calls them. */
function registryThatMustNotBeCalled(ids: string[]) {
  const calls: string[] = [];
  const client = {
    call: (_method: string, route: string) => {
      calls.push(route);
      return Promise.reject(new Error("a node was called"));
    },
    stream: () => Promise.reject(new Error("a node was streamed")),
  } as unknown as HostClient;
  return { calls, registry: HostRegistry.memory(ids.map(cfgHost), new Map(ids.map((id) => [id, client]))) };
}

describe("hub all-sessions route", () => {
  test("answers the store answer and calls no node", async () => {
    const { calls, registry } = registryThatMustNotBeCalled(["nas"]);
    const store = new SessionsStore({ localName: "the-hub", registry, presence: noPresence, bus: testHubBus() });
    store.set("local", list("l1"));
    store.set("nas", list("r1", "r2"));
    const app = testHubApp({
      sshUsable,
      cfg,
      instances,
      userAuth,
      hosts: registry,
      sessionsStore: store,
      sessionIndex,
    });
    const res = await app.request("/api/sessions");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(store.answer());
    expect(calls).toEqual([]);
    const body = store.answer();
    expect(body.sessions.map((session) => `${session.host.id}:${session.id}`)).toEqual([
      "local:l1",
      "nas:r1",
      "nas:r2",
    ]);
  });

  test("the CLI route /cli/api/sessions answers the same", async () => {
    const { calls, registry } = registryThatMustNotBeCalled(["nas"]);
    const store = new SessionsStore({ localName: "the-hub", registry, presence: noPresence, bus: testHubBus() });
    store.set("nas", list("r1"));
    const app = testHubApp({
      sshUsable,
      cfg,
      instances,
      userAuth,
      hosts: registry,
      sessionsStore: store,
      sessionIndex,
      cli,
    });
    const browser: unknown = await (await app.request("/api/sessions")).json();
    const res = await app.request("/cli/api/sessions");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(browser);
    expect(browser).toEqual(store.answer());
    expect(calls).toEqual([]);
  });

  test("createApp with no sessionIndex builds one and feeds local into the store", () => {
    const registry = HostRegistry.memory([], new Map());
    const store = new SessionsStore({ localName: "the-hub", registry, presence: noPresence, bus: testHubBus() });
    // No claudeHome: the index emits one unavailable list as soon as it starts, with no timer and no scan.
    testHubApp({
      sshUsable,
      cfg,
      instances,
      userAuth,
      hosts: registry,
      sessionsStore: store,
    });
    expect(store.answer().hosts).toEqual([{ id: "local", name: "the-hub", status: "unavailable" }]);
    expect(store.available("local")).toBe(false);
  });

  test("createApp with no store and no presence answers the local list from its own store", async () => {
    const app = testHubApp({ sshUsable, cfg, instances, userAuth });
    const body: unknown = await (await app.request("/api/sessions")).json();
    expect(body).toEqual({ sessions: [], hosts: [{ id: "local", name: "the-hub", status: "unavailable" }] });
  });
});
