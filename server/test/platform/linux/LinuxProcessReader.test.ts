import { expect, test } from "bun:test";
import { LinuxProcessReader } from "../../../src/platform/linux/LinuxProcessReader";
import type { MemoryReads } from "../../../src/platform/linux/memory";
import type { ProcessRow, SessionRoot } from "../../../src/sessions";

function reads(files: Partial<Record<string, string>>, pids: number[], asked: string[] = []): MemoryReads {
  return {
    readFile: (path) => {
      asked.push(path);
      const text = files[path];
      return text === undefined ? Promise.reject(new Error("ENOENT")) : Promise.resolve(text);
    },
    pids: () => Promise.resolve(pids),
  };
}

interface Details {
  kb?: number;
  uid?: number;
  comm?: string;
  argv?: string[];
  cgroup?: string;
}

function proc(pid: number, ppid: number, details: Details = {}) {
  const { kb = 1, uid = 1000, comm = "a ) b", argv = [comm], cgroup = "/system.slice/x.service" } = details;
  return {
    [`/proc/${pid}/stat`]: `${pid} (${comm}) S ${ppid} 1 1`,
    [`/proc/${pid}/status`]: `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nRssAnon:\t${kb} kB\n`,
    [`/proc/${pid}/comm`]: `${comm}\n`,
    [`/proc/${pid}/cmdline`]: argv.map((part) => `${part}\0`).join(""),
    [`/proc/${pid}/cgroup`]: `0::${cgroup}\n`,
  };
}

/** The reader with its answer by pid, which is shorter to assert on. */
function linux(source: MemoryReads) {
  const real = new LinuxProcessReader(source);
  return {
    read: async (roots: SessionRoot[], options: { targets: boolean }) =>
      new Map([...(await real.read(roots, options))].map(([claim, rows]) => [claim.pid, rows])),
  };
}

const root = (pid: number): SessionRoot => ({ pid, uid: 1000 });
const byPid = (rows: ProcessRow[] | undefined) => rows?.toSorted((left, right) => left.pid - right.pid);

test("returns the tree with names, bytes and targets", async () => {
  const files = {
    ...proc(10, 1, { kb: 10, comm: "claude" }),
    ...proc(11, 10, { kb: 5, comm: "node", argv: ["/usr/bin/node", "/srv/app/server.js"] }),
    ...proc(12, 11, { kb: 2, comm: "sleep", argv: ["sleep", "60"] }),
    ...proc(13, 1, { kb: 99 }),
  };
  const got = await linux(reads(files, [10, 11, 12, 13])).read([root(10)], { targets: true });
  expect(byPid(got.get(10))).toEqual([
    { pid: 10, ppid: 1, name: "claude", bytes: 10 * 1024 },
    { pid: 11, ppid: 10, name: "node", target: "app/server.js", bytes: 5 * 1024 },
    { pid: 12, ppid: 11, name: "sleep", bytes: 2 * 1024 },
  ]);
});

test("counts a process inside an instance unit cgroup", async () => {
  const files = proc(10, 1, { kb: 7, comm: "claude", cgroup: "/system.slice/claude-rc-aaaaaaaaaaaa.service" });
  const got = await linux(reads(files, [10])).read([root(10)], { targets: false });
  expect(got.get(10)).toEqual([{ pid: 10, ppid: 1, name: "claude", bytes: 7 * 1024 }]);
});

test("gives no entry for a root of another user", async () => {
  const asked: string[] = [];
  const files = { ...proc(10, 1, { uid: 0 }), ...proc(11, 10), ...proc(20, 1) };
  const reader = linux(reads(files, [10, 11, 20], asked));
  const got = await reader.read([root(10), { pid: 20 }], { targets: true });
  expect(got.size).toBe(0);
  expect(asked.filter((path) => path.endsWith("/cmdline"))).toEqual([]);
});

test("leaves out a child of another user and its children", async () => {
  const asked: string[] = [];
  const files = { ...proc(10, 1), ...proc(11, 10, { uid: 0 }), ...proc(12, 11) };
  const got = await linux(reads(files, [10, 11, 12], asked)).read([root(10)], { targets: true });
  expect(got.get(10)?.map((row) => row.pid)).toEqual([10]);
  expect(asked.filter((path) => path.endsWith("/cmdline"))).toEqual(["/proc/10/cmdline"]);
});

test("answers by the root object, so a claim of another user gets nothing", async () => {
  const files = proc(10, 1);
  const forged = { pid: 10, uid: 1001 };
  const truth = root(10);

  for (const roots of [
    [forged, truth],
    [truth, forged],
  ]) {
    const got = await new LinuxProcessReader(reads(files, [10])).read(roots, { targets: false });
    expect([...got.keys()]).toEqual([truth]);
    expect(got.has(forged)).toBe(false);
  }
});

test("skips a process that goes away", async () => {
  const files = { ...proc(10, 1), "/proc/11/stat": "11 (gone) S 10 1 1" };
  const got = await linux(reads(files, [10, 11])).read([root(10), root(30)], { targets: true });
  expect([...got.keys()]).toEqual([10]);
  expect(got.get(10)?.map((row) => row.pid)).toEqual([10]);
});

test("ends on a parent loop", async () => {
  const files = { ...proc(10, 11), ...proc(11, 10) };
  const got = await linux(reads(files, [10, 11])).read([root(10)], { targets: false });
  expect(byPid(got.get(10))?.map((row) => row.pid)).toEqual([10, 11]);
});

test("reads no cmdline without targets", async () => {
  const asked: string[] = [];
  const files = proc(10, 1, { comm: "node", argv: ["node", "/srv/app/server.js"] });
  const got = await linux(reads(files, [10], asked)).read([root(10)], { targets: false });
  expect(got.get(10)).toEqual([{ pid: 10, ppid: 1, name: "node", bytes: 1024 }]);
  expect(asked.filter((path) => path.endsWith("/cmdline"))).toEqual([]);
});
