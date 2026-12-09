import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config";
import { LinuxInstances } from "../../../src/platform/linux/LinuxInstances";
import { instanceMemory } from "../../../src/platform/linux/memory";
import type { MemoryReads } from "../../../src/platform/linux/memory";
import { resolveWithinRoots } from "../../../src/shared/paths";
import type { Runner } from "../../../src/shared/runner";
import { noUsers } from "../../fakemachine";
import { allTrusted } from "./alltrusted";

/** The machine parts of the instances: no users, every folder trusted, not root. */
const machineParts = { users: noUsers, trust: allTrusted, isRoot: () => false };

const I1 = "aaaaaaaaaaaa";
const I2 = "bbbbbbbbbbbb";
const unit = (id: string) => ({ id, cgroup: `/system.slice/claude-rc-${id}.service`, mainPid: 2 });
const bg = (...pids: number[]) => pids.map((pid) => ({ pid }));
const STAT = (id: string) => `/sys/fs/cgroup/system.slice/claude-rc-${id}.service/memory.stat`;

function reads(files: Partial<Record<string, string>>, pids: number[] = []): MemoryReads {
  return {
    readFile: (path) => {
      const text = files[path];
      return text === undefined ? Promise.reject(new Error("ENOENT")) : Promise.resolve(text);
    },
    pids: () => Promise.resolve(pids),
  };
}

function proc(pid: number, ppid: number, kb: number, at: { cgroup?: string; uid?: number } = {}) {
  const { cgroup = "/system.slice/claude-daemon.service", uid = 1000 } = at;
  return {
    "/proc/2/status": "Uid:\t1000\t1000\t1000\t1000\n",
    [`/proc/${pid}/stat`]: `${pid} (a ) b) S ${ppid} 1 1`,
    [`/proc/${pid}/status`]: `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nRssAnon:\t${kb} kB\n`,
    [`/proc/${pid}/cgroup`]: `0::${cgroup}\n`,
  };
}

test("anon is the unit part", async () => {
  const got = await instanceMemory([unit(I1)], new Map(), reads({ [STAT(I1)]: "anon 1000\nfile 9000\n" }));
  expect([...got]).toEqual([[I1, 1000]]);
});

test("a background tree adds RssAnon of the process and its child", async () => {
  const files = { [STAT(I1)]: "anon 1000\n", ...proc(10, 1, 10), ...proc(11, 10, 5), ...proc(12, 1, 99) };
  const got = await instanceMemory([unit(I1)], new Map([[I1, bg(10)]]), reads(files, [10, 11, 12]));
  expect(got.get(I1)).toBe(1000 + 15 * 1024);
});

test("a process in an instance unit is not added again", async () => {
  const files = { [STAT(I1)]: "anon 1000\n", ...proc(10, 1, 10, { cgroup: `/system.slice/claude-rc-${I2}.service` }) };
  const got = await instanceMemory([unit(I1)], new Map([[I1, bg(10)]]), reads(files, [10]));
  expect(got.get(I1)).toBe(1000);
});

test("one pid listed for two instances counts once", async () => {
  const files = { [STAT(I1)]: "anon 0\n", [STAT(I2)]: "anon 0\n", ...proc(10, 1, 1) };
  const background = new Map([
    [I1, bg(10)],
    [I2, bg(10)],
  ]);
  const got = await instanceMemory([unit(I1), unit(I2)], background, reads(files, [10]));
  expect([got.get(I1), got.get(I2)]).toEqual([1024, 0]);
});

test("a vanished process adds nothing", async () => {
  const got = await instanceMemory([unit(I1)], new Map([[I1, bg(10)]]), reads({ [STAT(I1)]: "anon 7\n" }, []));
  expect(got.get(I1)).toBe(7);
});

test("an unreadable memory.stat leaves only that instance out", async () => {
  const got = await instanceMemory([unit(I1), unit(I2)], new Map(), reads({ [STAT(I2)]: "anon 5\n" }));
  expect([...got]).toEqual([[I2, 5]]);
});

test("a paused unit has no entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "units-"));
  const cfg = { unitDir: dir, scope: "system" } as Config;
  const unitFile = "# managed-by: claude-rc-launcher path=/work/p\n[Service]\n";
  await writeFile(join(dir, `claude-rc-${I1}.service`), unitFile);
  const run: Runner = () => Promise.resolve({ code: 0, stdout: "ActiveState=inactive\nControlGroup=\n", stderr: "" });
  const instances = new LinuxInstances(cfg, run, resolveWithinRoots, { ...machineParts, memoryReads: reads({}) });
  expect((await instances.memory(new Map())).size).toBe(0);
  await rm(dir, { recursive: true, force: true });
});

test("a claimed process of another user adds nothing, nor do its children", async () => {
  const files = {
    [STAT(I1)]: "anon 1000\n",
    ...proc(10, 1, 10, { cgroup: "/init.scope", uid: 0 }),
    ...proc(11, 10, 5),
  };
  const got = await instanceMemory([unit(I1)], new Map([[I1, bg(10)]]), reads(files, [10, 11]));
  expect(got.get(I1)).toBe(1000);
});

test("one systemctl call with a timeout reads all units", async () => {
  const dir = await mkdtemp(join(tmpdir(), "units-"));
  for (const id of [I1, I2])
    await writeFile(join(dir, `claude-rc-${id}.service`), "# managed-by: claude-rc-launcher path=/work/p\n[Service]\n");
  const calls: { args: string[]; timeoutMs?: number }[] = [];

  const run: Runner = (_cmd, args, options) => {
    calls.push({ args, timeoutMs: options?.timeoutMs });
    const block = (id: string) =>
      `Id=claude-rc-${id}.service\nActiveState=active\nMainPID=2\nControlGroup=/system.slice/claude-rc-${id}.service`;
    return Promise.resolve({ code: 0, stdout: `${block(I1)}\n\n${block(I2)}\n`, stderr: "" });
  };

  const instances = new LinuxInstances({ unitDir: dir, scope: "system" } as Config, run, resolveWithinRoots, {
    ...machineParts,
    memoryReads: reads({ [STAT(I1)]: "anon 1\n", [STAT(I2)]: "anon 2\n" }),
  });
  expect([...(await instances.memory(new Map()))]).toEqual([
    [I1, 1],
    [I2, 2],
  ]);
  expect(calls).toHaveLength(1);
  expect(calls[0].timeoutMs).toBeGreaterThan(0);
  await rm(dir, { recursive: true, force: true });
});
