import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createNodeApp, instanceApi, onError } from "../src/app";
import type { Config } from "../src/config/parse";
import { NodeEvents } from "../src/hosts/NodeEvents";
import type { InstanceIndex } from "../src/instances/InstanceIndex";
import type { Instances } from "../src/instances/types";

const ID = "0123456789ab";
const cfg = { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config;
const inst = { id: ID, path: "/srv/p", name: "n", state: "active", startedAt: null };
const instances = {
  list: () => Promise.resolve([inst]),
  memory: () => Promise.resolve(new Map([[ID, 42]])),
  stop: () => Promise.resolve(),
  pause: () => Promise.resolve(),
} as unknown as Instances;
const auth: MiddlewareHandler = async (_context, next) => next();
const sshUsable = () => Promise.resolve(true);

let logged: string[] = [];
const realLog = console.log;
beforeEach(() => {
  logged = [];
  console.log = (...parts: unknown[]) => void logged.push(parts.join(" "));
});
afterEach(() => {
  console.log = realLog;
});

function node() {
  const active: boolean[] = [];
  const events = new NodeEvents();
  const app = createNodeApp({
    cfg,
    instances,
    auth,
    sshUsable,
    events,
    sessionSource: { start: () => {}, stop: () => {}, setActive: (value) => void active.push(value) },
  });
  return { app, events, sessionActive: active };
}

const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };

test("GET /instances has memory and the read header", async () => {
  const before = Date.now();
  const res = await node().app.request("/api/instances");
  expect(await res.json()).toEqual([{ ...inst, memory: 42 }]);
  expect(Date.parse(res.headers.get("x-instances-read-at") ?? "")).toBeGreaterThanOrEqual(before);
});

test("the node publishes the instance list as an event and keeps it", async () => {
  const { events } = node();
  expect(events.latestInstances()).toBeNull();
  await Bun.sleep(20);
  expect(events.latestInstances()?.instances).toEqual([{ ...inst, memory: 42 }]);
});

test("instance-watch answers 204, writes no audit line and leaves the session scan alone", async () => {
  const { app, sessionActive } = node();
  expect((await app.request("/api/instance-watch", post)).status).toBe(204);
  expect(logged.filter((line) => line.startsWith("audit"))).toEqual([]);
  expect(sessionActive).toEqual([]);
});

test("a pause triggers an instance scan", async () => {
  const triggers: unknown[] = [];
  const instanceIndex = { trigger: (value: unknown) => void triggers.push(value) } as unknown as InstanceIndex;
  const app = new Hono();
  app.onError(onError);
  app.route("/", instanceApi({ cfg, instances, sshUsable, instanceIndex }));
  expect((await app.request(`/instances/${ID}/pause`, post)).status).toBe(204);
  expect(triggers).toEqual([{ scope: "all" }]);
});
