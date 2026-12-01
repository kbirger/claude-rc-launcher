import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import { createApp } from "../../../src/app";
import type { UserAuthStrategy } from "../../../src/auth/user";
import type { Config } from "../../../src/config/parse";
import type { Instances } from "../../../src/instances/types";
import { sessionsStream } from "../../../src/sessions/api/stream";
import { SessionCatalog } from "../../../src/sessions/SessionCatalog";
import { SessionIndex } from "../../../src/sessions/SessionIndex";
import type { HostPart, StoreChange } from "../../../src/sessions/SessionsStore";
import type { ChangeSource } from "../../../src/shared/PollSource";
import type { Presence } from "../../../src/shared/presence";
import { trackStreams } from "../../../src/shared/sse";
import { fakeTimers } from "../../faketimers";
import { defined } from "../../support";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

const tick = async (count = 3) => {
  for (let step = 0; step < count; step++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
  const dec = new TextDecoder();
  let text = "";

  while (!pattern.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value);
  }

  return text;
};

const part = (id: string, status: HostPart["host"]["status"] = "ok"): HostPart => ({
  host: { id, name: id.toUpperCase(), status },
  rows: [],
});

function fakeStore() {
  const subs = new Set<(change: StoreChange) => void>();
  let answer = { sessions: [], hosts: [part("local").host] };
  return {
    answer: () => answer,
    setAnswer: (next: typeof answer) => void (answer = next),
    subscribe: (fn: (change: StoreChange) => void) => (subs.add(fn), () => void subs.delete(fn)),
    emit: (change: StoreChange) => {
      subs.forEach((subscriber) => {
        subscriber(change);
      });
    },
    count: () => subs.size,
  };
}

function setup() {
  const store = fakeStore();
  const counts = { opened: 0, closed: 0 };

  const viewers = {
    opened: () => {
      counts.opened++;
    },
    closed: () => {
      counts.closed++;
    },
  };

  const timers = fakeTimers();
  const app = new Hono();
  trackStreams(app);
  app.get("/s", sessionsStream({ store: store, viewers, keepaliveMs: 1_000, timers }));
  const open = async () => defined((await app.request("/s")).body).getReader();
  return { store, counts, timers, open };
}

describe("sessionsStream", () => {
  test("the stream first sends the store answer as snapshot", async () => {
    const harness = setup();
    const reader = await harness.open();
    expect(await readUntil(reader, /\n\n/)).toBe(
      `event: snapshot\ndata: ${JSON.stringify(harness.store.answer())}\n\n`,
    );
    await reader.cancel();
  });

  test("a later store change gives a host event", async () => {
    const harness = setup();
    const reader = await harness.open();
    await readUntil(reader, /\n\n/);
    harness.store.emit({ type: "host", part: part("nas") });
    expect(await readUntil(reader, /\n\n/)).toBe(`event: host\ndata: ${JSON.stringify(part("nas"))}\n\n`);
    await reader.cancel();
  });

  test("a registry change gives a new snapshot", async () => {
    const harness = setup();
    const reader = await harness.open();
    await readUntil(reader, /\n\n/);
    const next = { sessions: [], hosts: [part("local").host, part("nas", "loading").host] };
    harness.store.setAnswer(next);
    harness.store.emit({ type: "reset" });
    expect(await readUntil(reader, /\n\n/)).toBe(`event: snapshot\ndata: ${JSON.stringify(next)}\n\n`);
    await reader.cancel();
  });

  test("opening calls opened() once, and an abort calls closed() once", async () => {
    const harness = setup();
    const reader = await harness.open();
    await readUntil(reader, /\n\n/);
    expect(harness.counts).toEqual({ opened: 1, closed: 0 });
    await reader.cancel();
    await tick();
    expect(harness.counts).toEqual({ opened: 1, closed: 1 });
  });

  test("a close that runs twice calls closed() once", async () => {
    // The abort runs close() from onAbort, and the end of the handler runs it again from finally.
    const harness = setup();
    const first = await harness.open();
    const second = await harness.open();
    await readUntil(first, /\n\n/);
    await readUntil(second, /\n\n/);
    await first.cancel();
    await tick(5);
    expect(harness.counts).toEqual({ opened: 2, closed: 1 });
    await second.cancel();
    await tick(5);
    expect(harness.counts).toEqual({ opened: 2, closed: 2 });
  });

  test("a closed stream unsubscribes from the store", async () => {
    const harness = setup();
    const reader = await harness.open();
    await readUntil(reader, /\n\n/);
    expect(harness.store.count()).toBe(1);
    await reader.cancel();
    await tick();
    expect(harness.store.count()).toBe(0);
  });

  test("the stream sends a keepalive comment", async () => {
    const harness = setup();
    const reader = await harness.open();
    await readUntil(reader, /\n\n/);
    await harness.timers.advance(1_000);
    expect(await readUntil(reader, /\n\n/)).toBe(": keepalive\n\n");
    await harness.timers.advance(1_000);
    expect(await readUntil(reader, /\n\n/)).toBe(": keepalive\n\n");
    await reader.cancel();
    await tick();
    expect(harness.timers.pending()).toBe(0);
  });
});

describe("the sessions stream in createApp", () => {
  const cfg = {
    mode: "hub",
    name: "hub",
    port: 1,
    host: "x",
    publicUrl: "https://h.example",
    roots: ["/tmp"],
    hosts: [],
    stateDir: "/tmp/sessionsstream-test",
  } as unknown as Config;

  const ok: MiddlewareHandler = async (context, next) => {
    context.set("user" as never, { sub: "u1", name: "Ann", username: "ann", role: "read" } as never);
    await next();
  };

  const userAuth: UserAuthStrategy = { middleware: ok };
  const instances = { list: () => Promise.resolve([]) } as unknown as Instances;

  function hub() {
    const active: boolean[] = [];

    const source: ChangeSource = {
      start: () => {},
      stop: () => {},
      setActive: (flag) => void active.push(flag),
    };

    const sessionIndex = new SessionIndex({ instances, catalog: new SessionCatalog({}), source });
    const presenceSubs = new Set<(presence: Presence) => void>();
    const presence = {
      list: (): Presence[] => [],
      onChange: (fn: (presence: Presence) => void) => (presenceSubs.add(fn), () => void presenceSubs.delete(fn)),
    };
    const updates = { list: () => [], onChange: () => () => {} };
    const app = createApp({
      sshUsable,
      cfg,
      instances,
      userAuth,
      sessionIndex,
      presence,
      updates: updates as never,
      watchTimers: fakeTimers(),
      cli: {
        issuer: "https://i",
        clientId: "c",
        auth: ok,
        makeClient: (() => undefined) as never,
        enrollment: { hubKeys: [] },
      },
    });
    return { app, active };
  }

  test("a presence change gives a host event", async () => {
    const presenceSubs = new Set<(presence: Presence) => void>();
    const presence = {
      list: (): Presence[] => [],
      onChange: (fn: (presence: Presence) => void) => (presenceSubs.add(fn), () => void presenceSubs.delete(fn)),
    };
    const nas = { id: "nas", name: "NAS", url: "https://nas:1", auth: { type: "secret", secret: "x" } };
    const app = createApp({
      sshUsable,
      cfg: { ...cfg, hosts: [nas] } as Config,
      instances,
      userAuth,
      presence,
      hostClients: new Map([["nas", { call: () => Promise.resolve({ status: 204, body: null }) } as never]]),
    });
    const reader = defined((await app.request("/api/sessions/events")).body).getReader();
    await readUntil(reader, /\n\n/);
    const offline: Presence = { host: "nas", status: "offline", at: "t" };
    for (const subscriber of presenceSubs) subscriber(offline);
    const text = await readUntil(reader, /event: host\ndata: .*\n\n/);
    expect(text).toContain(
      `event: host\ndata: ${JSON.stringify({ host: { id: "nas", name: "NAS", status: "offline", error: "offline" }, rows: [] })}\n\n`,
    );
    await reader.cancel();
  });

  test("GET /cli/api/sessions/events is 404", async () => {
    const { app } = hub();
    expect((await app.request("/cli/api/sessions/events")).status).toBe(404);
    expect((await app.request("/cli/api/sessions")).status).toBe(200);
  });

  test("the shared stream /api/events does not open a viewer", async () => {
    const { app, active } = hub();
    const response = await app.request("/api/events");
    expect(response.status).toBe(200);
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    expect(active).toEqual([]);
    await reader.cancel();
  });

  test("an open sessions stream beats the local flag", async () => {
    const { app, active } = hub();
    const response = await app.request("/api/sessions/events");
    expect(response.status).toBe(200);
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    expect(active).toEqual([true]);
    await reader.cancel();
  });
});
