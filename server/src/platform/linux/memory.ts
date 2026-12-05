// The memory of each instance: the anonymous memory of its unit cgroup, plus that of its background session processes.
// MemoryCurrent of systemd is not used, because it includes the file cache.
import { readdir, readFile } from "node:fs/promises";

export interface MemoryReads {
  readFile(path: string): Promise<string>;
  /** The ids of the running processes. */
  pids(): Promise<number[]>;
}

export const procMemoryReads: MemoryReads = {
  readFile: (path) => readFile(path, "utf8"),
  pids: async () => (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number),
};

/** A process in an instance unit is part of the cgroup number of that instance. */
const INSTANCE_UNIT = /\/claude-rc-[0-9a-f]{12}\.service(\/|$)/m;

async function read(reads: MemoryReads, path: string): Promise<string | undefined> {
  return reads.readFile(path).catch(() => undefined);
}

/** The children of each process, from field 4 of /proc/<pid>/stat. The name can hold ")", so count after the last one. */
export async function childMap(reads: MemoryReads): Promise<Map<number, number[]>> {
  const children = new Map<number, number[]>();
  const pids = await reads.pids().catch(() => []);
  await Promise.all(
    pids.map(async (pid) => {
      const line = await read(reads, `/proc/${pid}/stat`);
      const parent = Number(
        line
          ?.slice(line.lastIndexOf(")") + 1)
          .trim()
          .split(/\s+/)[1],
      );
      if (parent > 0) children.set(parent, [...(children.get(parent) ?? []), pid]);
    }),
  );
  return children;
}

/** The real uid of a process, or undefined. */
async function uidOf(reads: MemoryReads, pid: number): Promise<string | undefined> {
  return /^Uid:\s+(\d+)/m.exec((await read(reads, `/proc/${pid}/status`)) ?? "")?.[1];
}

/**
 * RssAnon in bytes. A process that is gone, that an instance unit already counts, or that does not run as `uid` (the
 * user of the instance) gives 0: the instance user names these pids, so they must not read the memory of others.
 */
async function processAnon(reads: MemoryReads, pid: number, uid: string): Promise<number> {
  const cgroup = await read(reads, `/proc/${pid}/cgroup`);
  if (cgroup === undefined || INSTANCE_UNIT.test(cgroup)) return 0;
  const status = (await read(reads, `/proc/${pid}/status`)) ?? "";
  if (/^Uid:\s+(\d+)/m.exec(status)?.[1] !== uid) return 0;
  const match = /^RssAnon:\s+(\d+) kB$/m.exec(status);
  return match ? Number(match[1]) * 1024 : 0;
}

/**
 * RssAnon of the process trees under `roots` that run as `uid`. A pid in `seen` is counted already, and each counted
 * pid is added to it. A process of another user stays free for its own instance.
 */
async function treeAnon(
  reads: MemoryReads,
  tree: { roots: number[]; uid: string; children: Map<number, number[]> | undefined },
  seen: Set<number>,
): Promise<number> {
  let total = 0;
  const queue = [...tree.roots];

  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    if (seen.has(pid)) continue;
    const bytes = await processAnon(reads, pid, tree.uid);
    // Nothing to count, so the children are not followed.
    if (bytes === 0) continue;
    seen.add(pid);
    total += bytes;
    queue.push(...(tree.children?.get(pid) ?? []));
  }

  return total;
}

/**
 * RssAnon of the background process trees of one instance. Only processes of the user of its main process count, so
 * without background processes, or without that user, it is 0.
 */
async function backgroundAnon(
  reads: MemoryReads,
  unit: { roots: number[]; mainPid: number; children: Map<number, number[]> | undefined },
  seen: Set<number>,
): Promise<number> {
  const { roots, mainPid, children } = unit;
  const uid = roots.length ? await uidOf(reads, mainPid) : undefined;
  return uid === undefined ? 0 : treeAnon(reads, { roots, uid, children }, seen);
}

/**
 * Bytes by instance id. An instance whose memory.stat cannot be read has no entry. Each process counts once. The
 * background part is approximate, because processes can share pages.
 */
export async function instanceMemory(
  units: { id: string; cgroup: string; mainPid: number }[],
  background: Map<string, { pid: number }[]>,
  reads: MemoryReads,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const children = units.some((item) => background.get(item.id)?.length) ? await childMap(reads) : undefined;
  const seen = new Set<number>();

  for (const { id, cgroup, mainPid } of units) {
    const anon = /^anon (\d+)$/m.exec((await read(reads, `/sys/fs/cgroup${cgroup}/memory.stat`)) ?? "");
    if (!anon) continue;
    const roots = (background.get(id) ?? []).map((item) => item.pid);
    const extra = await backgroundAnon(reads, { roots, mainPid, children }, seen);
    out.set(id, Number(anon[1]) + extra);
  }

  return out;
}
