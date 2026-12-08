// @vitest-environment jsdom
import { beforeEach, expect, test } from "vitest";
import type { GlobalSession } from "./api";
import {
  DEFAULT_OPTIONS,
  LIST_OPTIONS_KEY,
  filterCount,
  isDefaultSort,
  matchesOptions,
  readOptions,
  sortRows,
  statusOf,
  writeOptions,
  type ListOptions,
} from "./listoptions";
import { sortSessions } from "./sessionorder";

const row = (id: string, over: Partial<GlobalSession> = {}): GlobalSession => ({
  id,
  root: "/r",
  startedAt: "2026-01-01T00:00:00.000Z",
  lastActiveAt: "2026-01-01T00:00:00.000Z",
  instance: { id: "0123456789ab", name: "i", path: "/p", state: "active" },
  host: { id: "local", name: "local" },
  ...over,
});
const busy = { status: "busy", remoteControl: false };
const idle = { status: "idle", remoteControl: false };
const withOptions = (over: Partial<ListOptions>): ListOptions => ({ ...DEFAULT_OPTIONS, ...over });
const ids = (rows: GlobalSession[]) => rows.map((entry) => entry.id);

beforeEach(() => sessionStorage.clear());

test("statusOf names busy, idle and offline; a live row without a status is idle", () => {
  expect(statusOf(row("a", { live: busy }))).toBe("busy");
  expect(statusOf(row("a", { live: idle }))).toBe("idle");
  expect(statusOf(row("a", { live: { remoteControl: false } }))).toBe("idle");
  expect(statusOf(row("a"))).toBe("offline");
});

test("empty filters match every row", () => {
  expect(matchesOptions(row("a"), DEFAULT_OPTIONS)).toBe(true);
  expect(matchesOptions(row("a", { live: busy, origin: "script" }), DEFAULT_OPTIONS)).toBe(true);
});

test("a status filter matches any of its choices", () => {
  const options = withOptions({ status: ["busy", "idle"] });
  expect(matchesOptions(row("a", { live: busy }), options)).toBe(true);
  expect(matchesOptions(row("a", { live: idle }), options)).toBe(true);
  expect(matchesOptions(row("a"), options)).toBe(false);
});

test("a type filter matches the origin or the Remote Control flag", () => {
  const options = withOptions({ type: ["server", "terminal"] });
  expect(matchesOptions(row("a", { origin: "server" }), options)).toBe(true);
  expect(matchesOptions(row("a", { origin: "terminal" }), options)).toBe(true);
  expect(matchesOptions(row("a", { origin: "script" }), options)).toBe(false);
  const remote = withOptions({ type: ["remote-control"] });
  expect(matchesOptions(row("a", { remoteControl: true }), remote)).toBe(true);
  expect(matchesOptions(row("a", { live: { status: "idle", remoteControl: true } }), remote)).toBe(true);
  expect(matchesOptions(row("a"), remote)).toBe(false);
});

test("status and type must both match", () => {
  const options = withOptions({ status: ["busy"], type: ["server"] });
  expect(matchesOptions(row("a", { live: busy, origin: "server" }), options)).toBe(true);
  expect(matchesOptions(row("a", { live: busy, origin: "script" }), options)).toBe(false);
  expect(matchesOptions(row("a", { origin: "server" }), options)).toBe(false);
});

test("a row from an old node without an origin never matches an origin choice, but matches Remote control", () => {
  expect(matchesOptions(row("a"), withOptions({ type: ["server"] }))).toBe(false);
  expect(matchesOptions(row("a", { remoteControl: true }), withOptions({ type: ["remote-control"] }))).toBe(true);
});

test("recent activity with grouping keeps the running-first order of sortSessions", () => {
  const rows = [
    row("old", { lastActiveAt: "2026-01-01T00:00:00.000Z" }),
    row("new", { lastActiveAt: "2026-03-01T00:00:00.000Z" }),
    row("idle", { live: idle }),
    row("busy", { live: busy, lastActiveAt: "2025-01-01T00:00:00.000Z" }),
  ];
  expect(ids(sortRows(rows, DEFAULT_OPTIONS))).toEqual(ids(sortSessions(rows)));
  expect(ids(sortRows(rows, DEFAULT_OPTIONS))).toEqual(["busy", "idle", "new", "old"]);
});

test("recent activity without grouping orders by time only, then id", () => {
  const rows = [
    row("b", { lastActiveAt: "2026-01-01T00:00:00.000Z" }),
    row("a", { lastActiveAt: "2026-01-01T00:00:00.000Z" }),
    row("busy-old", { live: busy, lastActiveAt: "2025-01-01T00:00:00.000Z" }),
    row("offline-new", { lastActiveAt: "2026-03-01T00:00:00.000Z" }),
  ];
  expect(ids(sortRows(rows, withOptions({ grouped: false })))).toEqual(["offline-new", "a", "b", "busy-old"]);
});

test.each([true, false])("memory sort (grouped %s) puts the highest first and rows without memory last", (grouped) => {
  const rows = [
    row("none-old", { lastActiveAt: "2026-01-01T00:00:00.000Z" }),
    row("small", { live: idle, memory: 10 }),
    row("none-new", { lastActiveAt: "2026-03-01T00:00:00.000Z" }),
    row("big", { live: busy, memory: 500 }),
  ];
  expect(ids(sortRows(rows, withOptions({ sort: "memory", grouped })))).toEqual([
    "big",
    "small",
    "none-new",
    "none-old",
  ]);
});

test("sortRows does not change the input array", () => {
  const rows = [row("b"), row("a")];
  sortRows(rows, withOptions({ sort: "memory" }));
  expect(ids(rows)).toEqual(["b", "a"]);
});

test("filterCount counts the checked choices; isDefaultSort tells the default order", () => {
  expect(filterCount(DEFAULT_OPTIONS)).toBe(0);
  expect(filterCount(withOptions({ status: ["busy"], type: ["server", "script"] }))).toBe(3);
  expect(isDefaultSort(DEFAULT_OPTIONS)).toBe(true);
  expect(isDefaultSort(withOptions({ sort: "memory" }))).toBe(false);
  expect(isDefaultSort(withOptions({ grouped: false }))).toBe(false);
});

test("the options are saved and read back", () => {
  const options: ListOptions = { status: ["busy"], type: ["remote-control"], sort: "memory", grouped: false };
  writeOptions(options);
  expect(readOptions()).toEqual(options);
});

test.each(["not json", '{"sort":"bogus"}', '{"status":["x"]}', "[]", "null", '{"grouped":"yes"}'])(
  "a stored value of %s gives the defaults",
  (stored) => {
    sessionStorage.setItem(LIST_OPTIONS_KEY, stored);
    expect(readOptions()).toEqual(DEFAULT_OPTIONS);
  },
);

test("unknown choices in a stored filter are dropped and valid ones kept", () => {
  sessionStorage.setItem(LIST_OPTIONS_KEY, JSON.stringify({ status: ["busy", "x"], type: ["nope", "script"] }));
  expect(readOptions()).toEqual(withOptions({ status: ["busy"], type: ["script"] }));
});
