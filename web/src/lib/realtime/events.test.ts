import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { QueryClient } from "@tanstack/svelte-query";
import { connectEvents } from "./events";
import type { HostInfo } from "../features/hosts";
import type { UpdateEntry } from "../features/updates";

class FakeES {
  static all: FakeES[] = [];
  readyState = 1;
  closed = false;
  listeners: Record<string, ((value: object) => void)[]> = {};
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  addEventListener(item: string, value: (value: object) => void) {
    (this.listeners[item] ??= []).push(value);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(item: string, value: object = {}) {
    for (const helper of this.listeners[item] ?? []) helper(value);
  }
}

const entry = (host: string, status: UpdateEntry["status"] = "running"): UpdateEntry => ({
  host,
  startedAt: "t",
  startedBy: "u",
  from: "0.8.2",
  status,
});
const open = (path: string) => new FakeES(path) as unknown as EventSource;

type Timer = ReturnType<typeof setTimeout>;
type FakeTimer = { callback: () => void; ms: number; cleared: boolean };
// The code under test only passes a timer back to clearTimeout, so a fake one stands in for the real handle.
const asTimer = (value: unknown) => value as Timer;
let focusHandlers: (() => void)[] = [];
let client: QueryClient;
let invalidated: (readonly unknown[] | undefined)[];

beforeEach(() => {
  FakeES.all = [];
  focusHandlers = [];
  invalidated = [];

  vi.stubGlobal("addEventListener", (item: string, value: () => void) => {
    if (item === "focus") focusHandlers.push(value);
  });

  vi.stubGlobal("removeEventListener", (item: string, value: () => void) => {
    if (item === "focus") focusHandlers = focusHandlers.filter((focusHandler) => focusHandler !== value);
  });

  client = new QueryClient();
  const orig = client.invalidateQueries.bind(client);
  vi.spyOn(client, "invalidateQueries").mockImplementation((filters) => {
    invalidated.push(filters?.queryKey);
    return orig(filters);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const snap = (item: Record<string, unknown> = {}) => ({
  data: JSON.stringify({ updates: [], logs: {}, presence: [], ...item }),
});
const host = (id: string, item: Partial<HostInfo> = {}) => ({ id, name: id, status: "ok", version: "1.0.0", ...item });
const hostsOf = () => client.getQueryData(["hosts"]) as HostInfo[];

test("snapshot fills updates, logs and hosts", () => {
  connectEvents({ client, open });
  expect(FakeES.all[0]!.url).toBe("/api/events");
  client.setQueryData(["hosts"], [host("a"), host("b")]);
  FakeES.all[0]!.emit(
    "snapshot",
    snap({
      updates: [entry("a"), entry("b")],
      logs: { alpha: [{ line: "x", at: "t" }] },
      presence: [{ host: "a", status: "restarting", version: "1.0.0", at: "t" }],
    }),
  );
  expect(client.getQueryData(["updates"])).toEqual([entry("a"), entry("b")]);
  expect(client.getQueryData(["logs"])).toEqual({ alpha: [{ line: "x", at: "t" }] });
  expect(hostsOf()[0].status).toBe("restarting");
  expect(hostsOf()[1].status).toBe("ok");
  expect(invalidated).toEqual([]);
});

test("update replaces the entry of the same host or appends", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  es.emit("snapshot", snap({ updates: [entry("a"), entry("b")] }));
  es.emit("update", { data: JSON.stringify(entry("a", "updated")) });
  expect(client.getQueryData(["updates"])).toEqual([entry("a", "updated"), entry("b")]);
  es.emit("update", { data: JSON.stringify(entry("c")) });
  expect((client.getQueryData(["updates"]) as UpdateEntry[]).map((updateEntry) => updateEntry.host)).toEqual([
    "a",
    "b",
    "c",
  ]);
  expect(invalidated.length).toBe(3); // hosts for the status change of a, hosts for the new host c, history for the finished a
});

test("an update that changes only the step does not refetch hosts; a status change does", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  es.emit("snapshot", snap({ updates: [entry("a")] }));
  es.emit("update", { data: JSON.stringify({ ...entry("a"), step: "installing" }) });
  expect(invalidated).toEqual([]);
  expect((client.getQueryData(["updates"]) as UpdateEntry[])[0]!.step).toBe("installing");
  es.emit("update", { data: JSON.stringify(entry("a", "failed")) });
  expect(invalidated).toEqual([["hosts"], ["history"]]);
});

test("a presence event patches the host and does not refetch", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  client.setQueryData(["hosts"], [host("a", { error: "old" })]);
  es.emit("presence", { data: JSON.stringify({ host: "a", status: "offline", reason: "unreachable", at: "t" }) });
  expect(hostsOf()[0]).toMatchObject({ status: "offline", version: "1.0.0", error: "unreachable" });
  es.emit("presence", { data: JSON.stringify({ host: "a", status: "online", version: "1.0.0", at: "t" }) });
  expect(hostsOf()[0].status).toBe("ok");
  expect(hostsOf()[0].error).toBeUndefined();
  expect(invalidated).toEqual([]);
});

test("a presence event with a new version refetches hosts", () => {
  connectEvents({ client, open });
  client.setQueryData(["hosts"], [host("a")]);
  FakeES.all[0]!.emit("presence", { data: JSON.stringify({ host: "a", status: "online", version: "1.1.0", at: "t" }) });
  expect(hostsOf()[0].version).toBe("1.1.0");
  expect(invalidated).toEqual([["hosts"]]);
});

test("a presence item for an unknown host refetches a loaded host list; a cold cache does nothing", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  es.emit("presence", { data: JSON.stringify({ host: "new", status: "online", version: "1.0.0", at: "t" }) });
  es.emit("snapshot", snap({ presence: [{ host: "new", status: "online", at: "t" }] }));
  expect(invalidated).toEqual([]);
  client.setQueryData(["hosts"], [host("a")]);
  es.emit("presence", { data: JSON.stringify({ host: "new", status: "online", version: "1.0.0", at: "t" }) });
  expect(invalidated).toEqual([["hosts"]]);
  es.emit(
    "snapshot",
    snap({
      presence: [
        { host: "n1", status: "online", at: "t" },
        { host: "n2", status: "online", at: "t" },
      ],
    }),
  );
  expect(invalidated).toEqual([["hosts"], ["hosts"]]);
});

test("an unknown presence status becomes error", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  client.setQueryData(["hosts"], [host("a")]);
  es.emit("presence", { data: JSON.stringify({ host: "a", status: "bogus", at: "t" }) });
  expect(hostsOf()[0].status).toBe("error");
  es.emit("presence", { data: JSON.stringify({ host: "a", status: "constructor", at: "t" }) });
  expect(hostsOf()[0].status).toBe("error");
});

test("a snapshot with logs null or an array still applies the rest", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  client.setQueryData(["hosts"], [host("a")]);

  for (const logs of [null, [], "x"]) {
    es.emit(
      "snapshot",
      snap({ updates: [entry("a")], logs, presence: [{ host: "a", status: "restarting", at: "t" }] }),
    );
    expect(client.getQueryData(["updates"])).toEqual([entry("a")]);
    expect(hostsOf()[0].status).toBe("restarting");
    expect(client.getQueryData(["logs"])).toBeUndefined();
    client.setQueryData(["updates"], undefined);
  }
});

test("a log event appends and keeps the last 200 lines of each host", () => {
  connectEvents({ client, open });
  const es = FakeES.all[0]!;
  for (let index = 0; index < 205; index++)
    es.emit("log", { data: JSON.stringify({ host: "a", line: `l${index}`, at: "t" }) });
  es.emit("log", { data: JSON.stringify({ host: "b", line: "x", at: "t" }) });
  const logs = client.getQueryData(["logs"]) as Record<string, { line: string }[]>;
  expect(logs.a!.length).toBe(200);
  expect(logs.a![0]!.line).toBe("l5");
  expect(logs.a![199]!.line).toBe("l204");
  expect(logs.b!.length).toBe(1);
  expect(invalidated).toEqual([]);
});

test("a bad snapshot shape is ignored", () => {
  connectEvents({ client, open });
  FakeES.all[0]!.emit("snapshot", { data: JSON.stringify([entry("a")]) });
  expect(client.getQueryData(["updates"])).toBeUndefined();
});

test("a closed stream reopens once on the next focus", () => {
  connectEvents({ client, open, delays: [] });
  const es = FakeES.all[0]!;
  es.readyState = 2;
  es.emit("error");
  expect(FakeES.all.length).toBe(1);
  expect(focusHandlers.length).toBe(1);
  focusHandlers[0]!();
  expect(FakeES.all.length).toBe(2);
  expect(focusHandlers.length).toBe(0);
});

test("a transient error is left to the browser", () => {
  connectEvents({ client, open, delays: [] });
  const es = FakeES.all[0]!;
  es.readyState = 0;
  es.emit("error");
  expect(focusHandlers.length).toBe(0);
  expect(FakeES.all.length).toBe(1);
});

test("stop closes the stream and removes the focus listener", () => {
  const stop = connectEvents({ client, open, delays: [] });
  const es = FakeES.all[0]!;
  es.readyState = 2;
  es.emit("error");
  stop();
  expect(es.closed).toBe(true);
  expect(focusHandlers.length).toBe(0);
  const es2 = FakeES.all.length;
  expect(es2).toBe(1);
});

test("stop closes a reopened stream", () => {
  const stop = connectEvents({ client, open, delays: [] });
  FakeES.all[0]!.readyState = 2;
  FakeES.all[0]!.emit("error");
  focusHandlers[0]!();
  stop();
  expect(FakeES.all[1]!.closed).toBe(true);
});

describe("retries", () => {
  let timers: FakeTimer[];
  const helper = () => ({
    client,
    open,
    setTimeout: (item: () => void, ms: number) => {
      const value = { callback: item, ms, cleared: false };
      timers.push(value);
      return asTimer(value);
    },
    clearTimeout: (item: Timer) => {
      (item as unknown as FakeTimer).cleared = true;
    },
  });
  const live = () => timers.filter((timer) => !timer.cleared);

  const close = () => {
    const es = FakeES.all[FakeES.all.length - 1]!;
    es.readyState = 2;
    es.emit("error");
  };

  beforeEach(() => {
    timers = [];
  });

  test("a closed stream reopens after 5 s, 15 s and 45 s, then waits for focus", () => {
    connectEvents(helper());

    for (const [item, ms] of [5000, 15000, 45000].entries()) {
      close();
      expect(live().length).toBe(1);
      expect(live()[0]!.ms).toBe(ms);
      timers.pop()!.callback();
      expect(FakeES.all.length).toBe(item + 2);
    }

    close();
    expect(live().length).toBe(0);
    expect(focusHandlers.length).toBe(1);
  });

  test("a message resets the retries", () => {
    connectEvents(helper());
    close();
    timers.pop()!.callback();
    FakeES.all[1]!.emit("snapshot", snap());
    close();
    expect(timers.pop()!.ms).toBe(5000);
  });

  test("the open event resets the retries", () => {
    connectEvents(helper());
    close();
    timers.pop()!.callback();
    FakeES.all[1]!.emit("open");
    close();
    expect(timers.pop()!.ms).toBe(5000);
  });

  test("stop clears a pending timer", () => {
    const stop = connectEvents(helper());
    close();
    stop();
    expect(live().length).toBe(0);
    expect(FakeES.all.length).toBe(1);
  });

  test("a focus after the retries are used up reopens once and resets the count", () => {
    connectEvents({ ...helper(), delays: [10] });
    close();
    timers.pop()!.callback();
    close();
    expect(focusHandlers.length).toBe(1);
    focusHandlers[0]!();
    expect(FakeES.all.length).toBe(3);
    expect(focusHandlers.length).toBe(0);
    close();
    expect(timers.pop()!.ms).toBe(10);
  });
});

describe("console lines and re-sync", () => {
  const mkLog = () => {
    const lines: string[] = [];
    return {
      lines,
      log: {
        info: (...args: unknown[]) => void lines.push(args.join(" ")),
        warn: (...args: unknown[]) => void lines.push(args.join(" ")),
      },
    };
  };

  test("logs open, snapshot, error and the reconnect, all with the prefix", () => {
    const { lines, log } = mkLog();
    connectEvents({ client, open, log, delays: [5000], setTimeout: () => asTimer(1) });
    const es = FakeES.all[0]!;
    es.emit("open");
    es.emit("snapshot", snap({ updates: [entry("a")], presence: [{ host: "a", status: "online", at: "t" }] }));
    es.readyState = 0;
    es.emit("error");
    es.readyState = 2;
    es.emit("error");
    expect(lines).toEqual([
      "[claude-rc] event stream open (open 1)",
      "[claude-rc] snapshot: 1 updates, 1 hosts",
      "[claude-rc] event stream error (ready state 0), the browser retries",
      "[claude-rc] event stream closed",
      "[claude-rc] event stream reconnect in 5s",
    ]);
  });

  test("never logs output lines or error text of a node", () => {
    const { lines, log } = mkLog();
    connectEvents({ client, open, log });
    const es = FakeES.all[0]!;
    es.emit("log", { data: JSON.stringify({ host: "a", line: "SECRET LINE", at: "t" }) });
    es.emit("update", { data: JSON.stringify({ ...entry("a", "failed"), error: "SECRET ERROR" }) });
    expect(lines.join("\n")).not.toContain("SECRET");
  });

  test("the first open reads nothing again, a later open reads updates, hosts and history again", () => {
    const { log } = mkLog();
    connectEvents({ client, open, log, delays: [0], setTimeout: (callback) => (callback(), asTimer(1)) });
    const first = FakeES.all[0]!;
    first.emit("open");
    expect(invalidated).toEqual([]);
    first.readyState = 2;
    first.emit("error");
    FakeES.all[1]!.emit("open");
    expect(invalidated).toEqual([["updates"], ["hosts"], ["history"], ["latest"]]);
  });

  test("a finished update re-reads the history, a step does not", () => {
    const { log } = mkLog();
    connectEvents({ client, open, log });
    const es = FakeES.all[0]!;
    es.emit("update", { data: JSON.stringify(entry("a")) });
    es.emit("update", { data: JSON.stringify({ ...entry("a"), step: "installing" }) });
    expect(invalidated.filter((item) => item?.[0] === "history").length).toBe(0);
    es.emit("update", { data: JSON.stringify(entry("a", "updated")) });
    expect(invalidated.filter((item) => item?.[0] === "history").length).toBe(1);
  });
});

test("a finished update that arrives by the poll (a cache write, not an event) refetches hosts and history", () => {
  connectEvents({ client, open });
  client.setQueryData(["updates"], [entry("local")]);
  expect(invalidated).toEqual([]);
  client.setQueryData(["updates"], [entry("local", "updated")]);
  expect(invalidated).toEqual([["hosts"], ["history"]]);
  client.setQueryData(["updates"], [{ ...entry("local", "updated") }]);
  expect(invalidated.length).toBe(2);
});

test("stop ends the watch of the update list", () => {
  const stop = connectEvents({ client, open });
  client.setQueryData(["updates"], [entry("a")]);
  stop();
  client.setQueryData(["updates"], [entry("a", "updated")]);
  expect(invalidated).toEqual([]);
});

test("after a hide and a visible state, the owned keys are invalidated", () => {
  let hidden = false;
  let fns: (() => void)[] = [];
  const visibility = {
    hidden: () => hidden,
    onChange: (fn: () => void) => (fns.push(fn), () => void (fns = fns.filter((file) => file !== fn))),
  };

  const set = (isHidden: boolean) => {
    hidden = isHidden;
    for (const file of [...fns]) file();
  };

  const timers: (() => void)[] = [];
  const stop = connectEvents({
    client,
    open,
    visibility,
    hiddenMs: 30_000,
    setTimeout: (file: () => void) => (timers.push(file), asTimer(timers.length)),
    clearTimeout: () => {},
  });
  FakeES.all[0]!.emit("open");
  set(true);
  timers.pop()!();
  expect(FakeES.all[0]!.closed).toBe(true);
  set(false);
  expect(FakeES.all.length).toBe(2);
  expect(invalidated).toEqual([]);
  FakeES.all[1]!.emit("open");
  expect(invalidated).toEqual([["updates"], ["hosts"], ["history"], ["latest"]]);
  stop();
  expect(fns.length).toBe(0);
});
