import { expect, test } from "bun:test";
import { splitCommandLine } from "../../../src/platform/windows/commandline";
import type { WinProcess } from "../../../src/platform/windows/memory";
import { sidText } from "../../../src/platform/windows/owner";
import { WinProcessReader } from "../../../src/platform/windows/WinProcessReader";
import type { ProcessRow, SessionRoot } from "../../../src/sessions";

const OWN = "S-1-5-21-1-2-3-1001";
const OTHER = "S-1-5-21-1-2-3-1002";

/** A process whose private bytes are its pid. */
const entry = (pid: number, ppid: number, created: bigint, name = "node.exe"): WinProcess => ({
  pid,
  ppid,
  name,
  created,
  privateBytes: pid,
});

interface Fakes {
  lines?: Record<number, string>;
  owners?: Record<number, string | undefined>;
  asked?: number[];
}

/** The reader with its answer by pid, which is shorter to assert on. */
function keyedByPid(real: WinProcessReader) {
  return {
    read: async (roots: SessionRoot[], options: { targets: boolean }) =>
      new Map([...(await real.read(roots, options))].map(([claim, rows]) => [claim.pid, rows])),
  };
}

/** A reader over a fixed snapshot. A pid without an owner entry belongs to the user of the node. */
function reader(processes: WinProcess[], { lines = {}, owners = {}, asked = [] }: Fakes = {}) {
  return keyedByPid(
    new WinProcessReader({
      snapshot: () => Promise.resolve(processes),
      commandLine: (pid) => {
        asked.push(pid);
        return Promise.resolve(lines[pid]);
      },
      ownerSid: (pid) => Promise.resolve(pid in owners ? owners[pid] : OWN),
    }),
  );
}

const root = (pid: number, procStart?: string): SessionRoot => ({ pid, procStart });
const byPid = (rows: ProcessRow[] | undefined) => rows?.toSorted((left, right) => left.pid - right.pid);

test("returns the tree with names, bytes and targets", async () => {
  const list = [
    entry(10, 1, 5n, "claude.exe"),
    entry(11, 10, 6n, "node.exe"),
    entry(12, 11, 7n, "cmd.exe"),
    entry(13, 1, 8n, "node.exe"),
  ];
  const lines = { 11: '"C:\\Program Files\\nodejs\\node.exe" C:\\work\\server.js' };
  const trees = await reader(list, { lines }).read([root(10, "5")], { targets: true });

  expect([...trees.keys()]).toEqual([10]);
  expect(byPid(trees.get(10))).toEqual([
    { pid: 10, ppid: 1, name: "claude", bytes: 10 },
    { pid: 11, ppid: 10, name: "node", target: "work/server.js", bytes: 11 },
    { pid: 12, ppid: 11, name: "cmd", bytes: 12 },
  ]);
});

test("without targets no command line is read", async () => {
  const asked: number[] = [];
  const list = [entry(10, 1, 5n), entry(11, 10, 6n)];
  const trees = await reader(list, { lines: { 11: "node server.js" }, asked }).read([root(10, "5")], {
    targets: false,
  });

  expect(byPid(trees.get(10))?.map((row) => row.target)).toEqual([undefined, undefined]);
  expect(asked).toEqual([]);
});

test("a wrong or missing procStart gives no entry", async () => {
  const list = [entry(10, 1, 5n), entry(20, 1, 6n)];
  const trees = await reader(list).read([root(10, "4"), root(20)], { targets: false });
  expect(trees.size).toBe(0);
});

test("a root that is not in the snapshot gives no entry, also with procStart undefined", async () => {
  const trees = await reader([entry(10, 1, 5n)]).read([root(30, "undefined"), root(31, "5")], { targets: false });
  expect(trees.size).toBe(0);
});

test("answers by the root object, so a wrong claim of a pid gets nothing", async () => {
  const real = new WinProcessReader({
    snapshot: () => Promise.resolve([entry(10, 1, 5n)]),
    commandLine: () => Promise.resolve(undefined),
    ownerSid: () => Promise.resolve(OWN),
  });
  const forged = root(10, "4");
  const truth = root(10, "5");

  for (const roots of [
    [forged, truth],
    [truth, forged],
  ]) {
    expect([...(await real.read(roots, { targets: false })).keys()]).toEqual([truth]);
  }
});

test("a root of another user gives no entry", async () => {
  const list = [entry(10, 1, 5n), entry(11, 10, 6n)];
  const trees = await reader(list, { owners: { 10: OTHER } }).read([root(10, "5")], { targets: false });
  expect(trees.size).toBe(0);
});

test("a root with an unknown owner gives no entry", async () => {
  const trees = await reader([entry(10, 1, 5n)], { owners: { 10: undefined } }).read([root(10, "5")], {
    targets: false,
  });
  expect(trees.size).toBe(0);
});

test("a child of another user or of an unknown owner is left out with its children", async () => {
  const list = [entry(10, 1, 5n), entry(11, 10, 6n), entry(12, 11, 7n), entry(13, 10, 6n), entry(14, 10, 6n)];
  const trees = await reader(list, { owners: { 11: OTHER, 13: undefined } }).read([root(10, "5")], {
    targets: false,
  });
  expect(byPid(trees.get(10))?.map((row) => row.pid)).toEqual([10, 14]);
});

test("when the owner of the node is unknown, nothing is given", async () => {
  const trees = await reader([entry(10, 1, 5n)], { owners: { [process.pid]: undefined } }).read([root(10, "5")], {
    targets: false,
  });
  expect(trees.size).toBe(0);
});

test("a child older than its parent is a reused pid and is skipped with its children", async () => {
  const list = [entry(10, 1, 5n), entry(11, 10, 4n), entry(12, 11, 6n), entry(13, 10, 5n)];
  const trees = await reader(list).read([root(10, "5")], { targets: false });
  expect(byPid(trees.get(10))?.map((row) => row.pid)).toEqual([10, 13]);
});

test("a parent loop ends", async () => {
  const list = [entry(10, 11, 5n), entry(11, 10, 5n)];
  const trees = await reader(list).read([root(10, "5")], { targets: false });
  expect(byPid(trees.get(10))?.map((row) => row.pid)).toEqual([10, 11]);
});

test("a failed command line gives a name with no target", async () => {
  const trees = await reader([entry(10, 1, 5n, "node.EXE")]).read([root(10, "5")], { targets: true });
  expect(trees.get(10)).toEqual([{ pid: 10, ppid: 1, name: "node", bytes: 10 }]);
});

test("a rejecting command line or owner does not fail the read", async () => {
  const processes = [entry(10, 1, 5n), entry(11, 10, 6n), entry(12, 10, 7n)];
  const failing = keyedByPid(
    new WinProcessReader({
      snapshot: () => Promise.resolve(processes),
      commandLine: () => Promise.reject(new Error("denied")),
      ownerSid: (pid) => (pid === 11 ? Promise.reject(new Error("denied")) : Promise.resolve(OWN)),
    }),
  );
  const trees = await failing.read([root(10, "5")], { targets: true });
  expect(trees.get(10)?.map((row) => row.pid)).toEqual([10, 12]);
});

test("each tree is read from one snapshot, and no roots read nothing", async () => {
  let snapshots = 0;
  const list = [entry(10, 1, 5n), entry(20, 1, 6n)];
  const counted = keyedByPid(
    new WinProcessReader({
      snapshot: () => {
        snapshots++;
        return Promise.resolve(list);
      },
      commandLine: () => Promise.resolve(undefined),
      ownerSid: () => Promise.resolve(OWN),
    }),
  );

  expect((await counted.read([], { targets: true })).size).toBe(0);
  expect(snapshots).toBe(0);
  expect([...(await counted.read([root(10, "5"), root(20, "6")], { targets: false })).keys()]).toEqual([10, 20]);
  expect(snapshots).toBe(1);
});

test("sidText reads a SID inside the buffer and refuses one outside it", () => {
  const buffer = Buffer.alloc(16 + 8 + 4 * 2);
  buffer.writeUInt8(1, 16);
  buffer.writeUInt8(2, 17);
  buffer.writeUInt8(5, 23);
  buffer.writeUInt32LE(21, 24);
  buffer.writeUInt32LE(1001, 28);

  expect(sidText(buffer, 16)).toBe("S-1-5-21-1001");
  expect(sidText(buffer, 20)).toBeUndefined();
  expect(sidText(buffer, 0)).toBeUndefined();
  expect(sidText(buffer, -8)).toBeUndefined();
  expect(sidText(buffer, 16.5)).toBeUndefined();
  buffer.writeUInt8(3, 17);
  expect(sidText(buffer, 16)).toBeUndefined();
});

test("splitCommandLine follows the CommandLineToArgvW rules", () => {
  expect(splitCommandLine('"C:\\Program Files\\node.exe" a\\"b "c d"')).toEqual([
    "C:\\Program Files\\node.exe",
    'a"b',
    "c d",
  ]);
  expect(splitCommandLine('C:\\a\\b.exe  x\\\\\\\\"y z" \t\\\\server\\share')).toEqual([
    "C:\\a\\b.exe",
    "x\\\\y z",
    "\\\\server\\share",
  ]);
  expect(splitCommandLine('a "" b\\\\')).toEqual(["a", "", "b\\\\"]);
  expect(splitCommandLine("  ")).toEqual([]);
});
