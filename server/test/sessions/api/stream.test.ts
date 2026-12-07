import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { Observable, Subject, defer, finalize } from "rxjs";
import type { MonoTypeOperatorFunction } from "rxjs";
import { describe, expect, test } from "bun:test";
import type { UserAuthStrategy } from "../../../src/auth/user";
import type { Config } from "../../../src/config/parse";
import type { WatchBeat } from "../../../src/hosts/nodeTopics";
import type { Instances } from "../../../src/instances/types";
import { sessionsStream } from "../../../src/sessions/api/handlers/stream";
import type { HostPart, StoreChange } from "../../../src/sessions/SessionsStore";
import type { Presence } from "../../../src/shared/presence";
import { trackStreams } from "../../../src/shared/sse";
import type { SseMessage } from "../../../src/shared/SseEdge";
import { whileWatched } from "../../../src/shared/whileWatched";
import { fakeTimers } from "../../faketimers";
import { testHubBus } from "../../hubbus";
import { defined } from "../../support";
import { testHubApp, testCatalog, testSessionIndex } from "../../wiring";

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
  const changes = new Subject<StoreChange>();
  let answer = { sessions: [], hosts: [part("local").host] };
  let open = 0;
  return {
    answer: () => answer,
    setAnswer: (next: typeof answer) => void (answer = next),
    // Counts the subscriptions from start to end, as the callback store did.
    changes: defer(() => (open++, changes)).pipe(finalize(() => open--)),
    emit: (change: StoreChange) => {
      changes.next(change);
    },
    count: () => open,
  };
}

function setup() {
  const store = fakeStore();
  const counts = { opened: 0, closed: 0 };

  // Counts its subscriptions: opened at subscribe, closed at unsubscribe.
  const beats = new Observable<never>(() => {
    counts.opened++;

    return () => {
      counts.closed++;
    };
  });
  // One whileWatched for each subscription, so that the counts are those of each stream and not of the shared beats.
  const watched: MonoTypeOperatorFunction<SseMessage> = (source) => defer(() => source.pipe(whileWatched(beats)));

  const timers = fakeTimers();
  const app = new Hono();
  trackStreams(app);
  app.get("/s", sessionsStream({ store: store, watched, keepaliveMs: 1_000, timers }));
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
    // The `sessions.watch` messages on the hub bus: the beats of the hub's own index.
    const active: WatchBeat[] = [];
    const bus = testHubBus();
    bus.subscribe("sessions.watch", (beat) => void active.push(beat));

    const sessionIndex = testSessionIndex({ instances, catalog: testCatalog({}) });
    const presence = { list: (): Presence[] => [] };
    const updates = { list: () => [] };
    const app = testHubApp({
      sshUsable,
      cfg,
      instances,
      userAuth,
      sessionIndex,
      bus,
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
    const bus = testHubBus();
    const presence = { list: (): Presence[] => [] };
    const nas = { id: "nas", name: "NAS", url: "https://nas:1", auth: { type: "secret", secret: "x" } };
    const app = testHubApp({
      sshUsable,
      cfg: { ...cfg, hosts: [nas] } as Config,
      instances,
      userAuth,
      presence,
      bus,
      hostClients: new Map([["nas", { call: () => Promise.resolve({ status: 204, body: null }) } as never]]),
    });
    const reader = defined((await app.request("/api/sessions/events")).body).getReader();
    await readUntil(reader, /\n\n/);
    const offline: Presence = { host: "nas", status: "offline", at: "t" };
    bus.publish("host.presence", offline);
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
    expect(active).toEqual([{}]);
    await reader.cancel();
  });
});
