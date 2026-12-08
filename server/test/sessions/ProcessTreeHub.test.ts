import { describe, expect, test } from "bun:test";
import type { HubTopics } from "../../src/hosts/hubTopics";
import { ProcessTreeHub } from "../../src/sessions/ProcessTreeHub";
import type { TreeKey, TreeUpdate } from "../../src/sessions/ProcessTreeHub";
import type { ProcessesPayload } from "../../src/sessions/ProcessWatches";
import { MessageBus } from "../../src/shared/MessageBus";
import type { Presence } from "../../src/shared/presence";
import { fakeTimers } from "../faketimers";
import { testHubBus } from "../hubbus";

const INSTANCE = "0123456789ab";
const SESSION = "11111111-2222-3333-4444-555555555555";
const REMOTE: TreeKey = { host: "nas", instance: INSTANCE, session: SESSION };
const LOCAL: TreeKey = { ...REMOTE, host: "local" };

const flush = () => Bun.sleep(1);

const payload = (scannedAt = "t1", bytes = 5): ProcessesPayload => ({
  instance: INSTANCE,
  session: SESSION,
  scannedAt,
  state: "ok",
  processes: [{ pid: 1, ppid: 0, name: "claude", bytes, total: bytes }],
});

function rig() {
  const state = {
    status: 204,
    fail: false,
    online: "online" as Presence["status"],
    local: "ok" as "ok" | "full",
    hold: undefined as Promise<void> | undefined,
  };
  const calls: unknown[][] = [];
  const localBeats: string[][] = [];
  const bus = testHubBus();
  const presenceOf = (): Presence => ({ host: "nas", status: state.online, at: "" });
  const timers = fakeTimers();
  const hub = new ProcessTreeHub({
    registry: {
      get: (id) =>
        id === "nas"
          ? {
              client: {
                call: async (...args) => {
                  calls.push(args);
                  await state.hold;
                  if (state.fail) throw new Error("unreachable");
                  return { status: state.status };
                },
              },
            }
          : undefined,
    },
    presence: {
      list: () => [presenceOf()],
    },
    bus,
    local: { beat: (instance, session) => (localBeats.push([instance, session]), state.local) },
    timers,
  });

  const watch = async (key: TreeKey = REMOTE) => {
    const updates: TreeUpdate[] = [];
    const subscription = hub.watch(key).subscribe((update) => void updates.push(update));
    await flush();

    const unsubscribe = () => {
      subscription.unsubscribe();
    };

    return { updates, unsubscribe, statuses: () => updates.map((update) => update.status) };
  };

  const advance = async (ms: number) => {
    await timers.advance(ms);
    await flush();
  };

  const turn = async (status: Presence["status"]) => {
    state.online = status;
    bus.publish("host.presence", presenceOf());
    await flush();
  };

  return { state, calls, localBeats, bus, timers, hub, watch, advance, turn };
}

describe("ProcessTreeHub", () => {
  test("two listeners share one beat, every 20 s, and the last release stops it", async () => {
    const { calls, timers, watch, advance } = rig();
    const first = await watch();
    const second = await watch();
    expect(calls).toEqual([
      ["POST", "/api/process-watch", { json: { instance: INSTANCE, session: SESSION }, timeoutMs: 3000 }],
    ]);
    expect(first.statuses()).toEqual(["loading"]);
    expect(second.statuses()).toEqual(["loading"]);
    await advance(20_000);
    expect(calls.length).toBe(2);
    first.unsubscribe();
    first.unsubscribe();
    await advance(20_000);
    expect(calls.length).toBe(3);
    second.unsubscribe();
    expect(timers.pending()).toBe(0);
    await advance(60_000);
    expect(calls.length).toBe(3);
  });

  test("a watch after stop() ends at once and leaves no timer", async () => {
    const { calls, localBeats, timers, hub, advance } = rig();
    hub.stop();

    for (const key of [REMOTE, LOCAL]) {
      const seen: TreeUpdate[] = [];
      let completed = false;

      hub.watch(key).subscribe({
        next: (update) => void seen.push(update),
        complete: () => void (completed = true),
      });
      expect(completed).toBe(true);
      expect(seen).toEqual([]);
    }

    expect(timers.pending()).toBe(0);
    await advance(60_000);
    expect(calls).toEqual([]);
    expect(localBeats).toEqual([]);
  });

  test("the last release drops the stored sample", async () => {
    const { hub, watch } = rig();
    const first = await watch();
    hub.set("nas", payload());
    first.unsubscribe();
    expect((await watch()).statuses()).toEqual(["loading"]);
  });

  test("a 404 answer is unsupported and stops the beat until the presence of the host changes", async () => {
    const { state, calls, timers, watch, advance, turn } = rig();
    state.status = 404;
    const listener = await watch();
    expect(listener.statuses()).toEqual(["loading", "unsupported"]);
    expect(timers.pending()).toBe(0);
    await advance(60_000);
    expect(calls.length).toBe(1);
    state.status = 204;
    await turn("restarting");
    expect(calls.length).toBe(1);
    expect(listener.statuses()).toEqual(["loading", "unsupported", "offline"]);
    await turn("online");
    expect(calls.length).toBe(2);
    expect(listener.statuses()).toEqual(["loading", "unsupported", "offline", "loading"]);
    await advance(20_000);
    expect(calls.length).toBe(3);
  });

  test("an online presence change of an unsupported host beats again", async () => {
    const { state, calls, watch, turn } = rig();
    state.status = 404;
    await watch();
    await turn("online");
    expect(calls.length).toBe(2);
  });

  for (const code of [400, 500, 503]) {
    test(`a ${String(code)} answer is an error, and a later good beat is loading again`, async () => {
      const { state, calls, watch, advance } = rig();
      state.status = code;
      const listener = await watch();
      expect(listener.statuses()).toEqual(["loading", "error"]);
      await advance(20_000);
      expect(calls.length).toBe(2);
      expect(listener.statuses()).toEqual(["loading", "error"]);
      state.status = 204;
      await advance(20_000);
      expect(listener.statuses()).toEqual(["loading", "error", "loading"]);
    });
  }

  test("a sample after a refused beat is kept by the next good beat", async () => {
    const { state, hub, watch, advance } = rig();
    state.status = 500;
    const listener = await watch();
    hub.set("nas", payload());
    state.status = 204;
    await advance(20_000);
    expect(listener.statuses()).toEqual(["loading", "error", "ok"]);
  });

  test("a good beat leaves an error sample of the node as it is", async () => {
    const { hub, watch, advance } = rig();
    const listener = await watch();
    hub.set("nas", { ...payload(), state: "error", processes: [] });
    await advance(20_000);
    expect(listener.statuses()).toEqual(["loading", "error"]);
  });

  for (const [code, status] of [[429, "busy"]] as const) {
    test(`a ${String(code)} answer is ${status}, until a beat succeeds`, async () => {
      const { state, watch, advance } = rig();
      state.status = code;
      const listener = await watch();
      expect(listener.statuses()).toEqual(["loading", status]);
      await advance(20_000);
      expect(listener.statuses()).toEqual(["loading", status]);
      state.status = 204;
      await advance(20_000);
      expect(listener.statuses()).toEqual(["loading", status, "loading"]);
    });
  }

  test("a thrown call changes nothing", async () => {
    const { state, calls, watch, advance } = rig();
    state.fail = true;
    const listener = await watch();
    await advance(20_000);
    expect(listener.statuses()).toEqual(["loading"]);
    expect(calls.length).toBe(2);
  });

  test("a host that is not online is offline with no call, and online again beats at once", async () => {
    const { state, calls, watch, advance, turn } = rig();
    state.online = "offline";
    const listener = await watch();
    expect(listener.statuses()).toEqual(["loading", "offline"]);
    await advance(20_000);
    expect(calls.length).toBe(0);
    await turn("online");
    expect(calls.length).toBe(1);
    expect(listener.statuses()).toEqual(["loading", "offline", "loading"]);
    await turn("online");
    expect(calls.length).toBe(1);
    await turn("restarting");
    expect(listener.updates.at(-1)).toEqual({ status: "offline" });
    await advance(20_000);
    expect(calls.length).toBe(1);
  });

  test("an empty presence list counts as not online", () => {
    const hub = new ProcessTreeHub({
      registry: { get: () => undefined },
      presence: { list: () => [] },
      bus: testHubBus(),
      local: { beat: () => "ok" },
      timers: fakeTimers(),
    });
    const updates: TreeUpdate[] = [];
    hub.watch(REMOTE).subscribe((update) => void updates.push(update));
    expect(updates.at(-1)).toEqual({ status: "offline" });
  });

  test("local needs no presence, and full is busy until a beat is ok", async () => {
    const { state, localBeats, calls, watch, advance } = rig();
    state.online = "offline";
    state.local = "full";
    const listener = await watch(LOCAL);
    expect(listener.statuses()).toEqual(["loading", "busy"]);
    expect(localBeats).toEqual([[INSTANCE, SESSION]]);
    state.local = "ok";
    await advance(20_000);
    expect(listener.statuses()).toEqual(["loading", "busy", "loading"]);
    expect(calls.length).toBe(0);
  });

  test("a local sample during the first beat reaches the first viewer", () => {
    const timers = fakeTimers();

    const hub: ProcessTreeHub = new ProcessTreeHub({
      registry: { get: () => undefined },
      presence: { list: () => [] },
      bus: testHubBus(),
      // The local watch sends its stored sample at once, during the beat.
      local: {
        beat: () => {
          hub.set("local", payload());
          return "ok";
        },
      },
      timers,
    });
    const updates: TreeUpdate[] = [];
    const subscription = hub.watch(LOCAL).subscribe((update) => void updates.push(update));
    expect(updates).toEqual([{ status: "loading" }, { status: "ok", scannedAt: "t1", processes: payload().processes }]);
    subscription.unsubscribe();
    expect(timers.pending()).toBe(0);
  });

  test("a sample reaches the listeners of its host only, and a new listener gets the stored one", async () => {
    const { hub, watch } = rig();
    const remote = await watch();
    const local = await watch(LOCAL);
    hub.set("nas", payload());
    const { processes } = payload();
    expect(remote.updates.at(-1)).toEqual({ status: "ok", scannedAt: "t1", processes });
    expect(local.statuses()).toEqual(["loading"]);
    expect((await watch()).updates).toEqual([{ status: "ok", scannedAt: "t1", processes }]);
  });

  test("a new scannedAt alone is not sent, but a new listener gets it", async () => {
    const { hub, watch } = rig();
    const listener = await watch();
    hub.set("nas", payload("t1"));
    hub.set("nas", payload("t2"));
    expect(listener.updates.length).toBe(2);
    expect((await watch()).updates[0].scannedAt).toBe("t2");
    hub.set("nas", payload("t3", 6));
    hub.set("nas", { ...payload("t4", 6), truncated: true });
    expect(listener.updates.length).toBe(4);
    expect(listener.updates.at(-1)?.truncated).toBe(true);
  });

  test("set ignores an unwatched key", async () => {
    const { hub, watch } = rig();
    hub.set("nas", payload());
    expect((await watch()).statuses()).toEqual(["loading"]);
  });

  test("an answer that lands after the last release does nothing", async () => {
    const { state, timers, watch } = rig();

    let release = () => {};

    state.hold = new Promise<void>((resolve) => (release = resolve));
    state.status = 404;
    const listener = await watch();
    listener.unsubscribe();
    release();
    await flush();
    expect(listener.statuses()).toEqual(["loading"]);
    expect(timers.pending()).toBe(0);
  });

  test("stop clears every timer and leaves the presence source", async () => {
    const { timers, bus, hub, watch } = rig();
    await watch();
    await watch(LOCAL);
    hub.stop();
    expect(timers.pending()).toBe(0);
    expect(bus.open("host.presence")).toBe(0);
  });

  test("stop ends the stream of each open tree", () => {
    const { hub } = rig();
    let ended = 0;
    const counter = {
      complete: () => {
        ended += 1;
      },
    };
    hub.watch(REMOTE).subscribe(counter);
    hub.watch(REMOTE).subscribe(counter);
    hub.watch(LOCAL).subscribe(counter);

    hub.stop();

    expect(ended).toBe(3);
  });
});

describe("ProcessTreeHub.listen", () => {
  test("a node.processes message is stored as set does, until the listen ends", async () => {
    const { hub, watch } = rig();
    const bus = new MessageBus<HubTopics>();
    const off = hub.listen(bus);
    const listener = await watch();

    bus.publish("node.processes", { host: "nas", value: { ...payload(), state: "error", processes: [] } });
    expect(listener.statuses()).toEqual(["loading", "error"]);
    off();
    bus.publish("node.processes", { host: "nas", value: payload("t2") });

    expect(listener.statuses()).toEqual(["loading", "error"]);
  });
});
