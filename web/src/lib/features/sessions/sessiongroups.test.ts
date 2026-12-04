import { expect, test } from "vitest";
import type { GlobalSession } from "./api";
import { groupKey, groupSessions } from "./sessiongroups";

const mk = (
  id: string,
  host: string,
  inst: string,
  { instName = inst, over = {} }: { instName?: string; over?: Partial<GlobalSession> } = {},
): GlobalSession => ({
  id,
  root: "/r",
  startedAt: "2026-01-01T00:00:00.000Z",
  lastActiveAt: "2026-01-01T00:00:00.000Z",
  instance: { id: inst, name: instName, path: "/p", state: "active" },
  host: { id: host, name: `name-${host}` },
  ...over,
});

test("groupKey joins the host and the instance", () => {
  expect(groupKey("a", "x")).toBe("a|x");
});

test("nodes follow the host order", () => {
  const groups = groupSessions([mk("1", "a", "x"), mk("2", "b", "y")], ["b", "a"]);
  expect(groups.map((node) => node.id)).toEqual(["b", "a"]);
});

test("unknown nodes come after the known ones, by name", () => {
  const rows = [mk("1", "zz", "x"), mk("2", "yy", "x"), mk("3", "a", "x")];
  expect(groupSessions(rows, ["a"]).map((node) => node.id)).toEqual(["a", "yy", "zz"]);
});

test("instances of a node sort by name", () => {
  const groups = groupSessions(
    [mk("1", "a", "z1", { instName: "zeta" }), mk("2", "a", "a1", { instName: "alpha" })],
    ["a"],
  );
  expect(groups[0].instances.map((inst) => inst.name)).toEqual(["alpha", "zeta"]);
});

test("the same instance id on two nodes gives two groups", () => {
  const groups = groupSessions([mk("1", "a", "x"), mk("2", "b", "x")], ["a", "b"]);
  expect(groups.flatMap((node) => node.instances.map((inst) => inst.key))).toEqual(["a|x", "b|x"]);
});

test("rows in a group keep their input order", () => {
  const groups = groupSessions([mk("3", "a", "x"), mk("1", "a", "x"), mk("2", "a", "x")], ["a"]);
  expect(groups[0].instances[0].rows.map((row) => row.id)).toEqual(["3", "1", "2"]);
});

test("running counts the live rows of a group", () => {
  const rows = [
    mk("1", "a", "x", { over: { live: { status: "busy", remoteControl: true } } }),
    mk("2", "a", "x", { over: { live: { status: "idle", remoteControl: true } } }),
    mk("3", "a", "x"),
  ];
  const inst = groupSessions(rows, ["a"])[0].instances[0];
  expect(inst.running).toBe(2);
  expect(inst.rows).toHaveLength(3);
});

test("no rows give no groups", () => {
  expect(groupSessions([], ["a"])).toEqual([]);
});
