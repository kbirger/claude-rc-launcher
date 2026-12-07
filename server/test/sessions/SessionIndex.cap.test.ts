import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import type { Config, HostConfig } from "../../src/config/parse";
import { createHostClient } from "../../src/hosts/client";
import type { HostEntry } from "../../src/hosts/HostRegistry";
import { NodeStreamState } from "../../src/hosts/NodeStreamState";
import type { Instances } from "../../src/instances/types";
import type { SessionCatalog } from "../../src/sessions/SessionCatalog";
import type { SessionsPayload } from "../../src/sessions/SessionIndex";
import type { Presence } from "../../src/shared/presence";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { UpdateLog } from "../../src/updates/UpdateLog";
import { fakeTimers } from "../faketimers";
import { createNodeWatchers } from "../hosts/nodewatchers";
import { newNodeBus } from "../nodebus";
import { testNodeApp } from "../wiring";

// A node with a very large session list: the whole path from the index to the hub watcher, through the real SSE reader.

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const ID = "0123456789ab";

const auth: MiddlewareHandler = async (context, next) => {
  if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
  context.set("caller" as never, "hub" as never);
  await next();
  return undefined;
};

const cfg = { mode: "node", name: "pi", roots: ["/srv"] } as unknown as Config;
const ROWS = 5_000;
const summaries = Array.from({ length: ROWS }, (_item, index) => ({
  id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
  root: "/srv/p",
  name: `a session with a long enough name to look real, number ${index}`,
  branch: "feat/some-branch",
  startedAt: new Date(T0).toISOString(),
  lastActiveAt: new Date(T0 + index * 1_000).toISOString(),
}));

describe("a node with a session list over the SSE cap", () => {
  test("the snapshot fits, the watcher stays online and gets the newest rows with truncated", async () => {
    const instances = {
      list: () => Promise.resolve([{ id: ID, path: "/srv/p", name: "p", state: "active", startedAt: null }]),
      claudeHome: () => Promise.resolve({ path: "/srv/p", home: "/home/p" }),
    } as unknown as Instances;

    const catalog = {
      instance: () => ({ list: () => Promise.resolve(summaries) }),
      readLive: () => Promise.resolve(new Map()),
    } as unknown as SessionCatalog;
    const events = new NodeStreamState(newNodeBus());
    const app = testNodeApp({
      sshUsable: () => Promise.resolve(true),
      cfg,
      instances,
      auth,
      events,
      pollScheduler: new TimersScheduler(fakeTimers()),
      sessions: catalog,
    });
    for (let step = 0; step < 100 && !events.latestSessions(); step++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events.latestSessions()).not.toBeNull();

    const host: HostConfig = { id: "pi", name: "pi", url: "https://pi.test:8443", ca: "", auth: { type: "hub_key" } };
    const client = createHostClient(host, () => Promise.resolve("Bearer ok"), {
      fetch: (async (url: URL, init: RequestInit) =>
        app.request(url.pathname, {
          headers: init.headers,
          ...(init.signal ? { signal: init.signal } : {}),
        })) as unknown as typeof fetch,
    });
    const entry: HostEntry = { host, client, source: "managed" };
    const registry = {
      list: () => [entry],
      get: (id: string) => (id === "pi" ? entry : undefined),
      onChange: () => () => {},
    };
    let first!: (presence: Presence) => void;
    const firstPresence = new Promise<Presence>((resolve) => (first = resolve));
    let gotSessions!: (payload: SessionsPayload) => void;
    const sessions = new Promise<SessionsPayload>((resolve) => (gotSessions = resolve));
    const watchers = createNodeWatchers({
      registry: registry,
      log: new UpdateLog(),
      onPresence: (presence) => {
        first(presence);
      },
      onStep: () => {},
      onSessions: (_host, payload) => {
        gotSessions(payload);
      },
      // No real time passes: the silence timer and the retry waits never end.
      sleep: () => new Promise<void>(() => {}),
      random: () => 0,
    });

    try {
      const presence = await firstPresence;
      expect(presence.status).toBe("online");
      const got = await sessions;
      expect(got.truncated).toBe(true);
      expect(got.sessions.length).toBeGreaterThan(1_000);
      expect(got.sessions.length).toBeLessThan(ROWS);
      expect(got.sessions.map((session) => session.id)).toContain(summaries[ROWS - 1].id);
      expect(got.sessions.map((session) => session.id)).not.toContain(summaries[0].id);
      expect(watchers.presence().map((item) => item.status)).toEqual(["online"]);
    } finally {
      watchers.stop();
    }
  });
});
