import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config";
import { LinuxInstances } from "../../../src/platform/linux/LinuxInstances";
import { instanceMemory } from "../../../src/platform/linux/memory";
import type { MemoryReads } from "../../../src/platform/linux/memory";
import type { Runner } from "../../../src/shared/runner";

const I1 = "aaaaaaaaaaaa";
const I2 = "bbbbbbbbbbbb";
const unit = (id: string) => ({ id, cgroup: `/system.slice/claude-rc-${id}.service` });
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

function proc(pid: number, ppid: number, kb: number, cgroup = "/system.slice/claude-daemon.service") {
  return {
    [`/proc/${pid}/stat`]: `${pid} (a ) b) S ${ppid} 1 1`,
    [`/proc/${pid}/status`]: `Name:\tx\nRssAnon:\t${kb} kB\n`,
    [`/proc/${pid}/cgroup`]: `0::${cgroup}\n`,
  };
}

test("anon is the unit part", async () => {
  const got = await instanceMemory([unit(I1)], new Map(), reads({ [STAT(I1)]: "anon 1000\nfile 9000\n" }));
  expect([...got]).toEqual([[I1, 1000]]);
});

test("a background tree adds RssAnon of the process and its child", async () => {
  const files = { [STAT(I1)]: "anon 1000\n", ...proc(10, 1, 10), ...proc(11, 10, 5), ...proc(12, 1, 99) };
  const got = await instanceMemory([unit(I1)], new Map([[I1, [10]]]), reads(files, [10, 11, 12]));
  expect(got.get(I1)).toBe(1000 + 15 * 1024);
});

test("a process in an instance unit is not added again", async () => {
  const files = { [STAT(I1)]: "anon 1000\n", ...proc(10, 1, 10, `/system.slice/claude-rc-${I2}.service`) };
  const got = await instanceMemory([unit(I1)], new Map([[I1, [10]]]), reads(files, [10]));
  expect(got.get(I1)).toBe(1000);
});

test("one pid listed for two instances counts once", async () => {
  const files = { [STAT(I1)]: "anon 0\n", [STAT(I2)]: "anon 0\n", ...proc(10, 1, 1) };
  const background = new Map([
    [I1, [10]],
    [I2, [10]],
  ]);
  const got = await instanceMemory([unit(I1), unit(I2)], background, reads(files, [10]));
  expect([got.get(I1), got.get(I2)]).toEqual([1024, 0]);
});

test("a vanished process adds nothing", async () => {
  const got = await instanceMemory([unit(I1)], new Map([[I1, [10]]]), reads({ [STAT(I1)]: "anon 7\n" }, []));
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
  const instances = new LinuxInstances(cfg, run, undefined, { memoryReads: reads({}) });
  expect((await instances.memory(new Map())).size).toBe(0);
  await rm(dir, { recursive: true, force: true });
});
