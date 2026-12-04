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
async function childMap(reads: MemoryReads): Promise<Map<number, number[]>> {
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

/** RssAnon in bytes. A process that is gone, or that an instance unit already counts, gives 0. */
async function processAnon(reads: MemoryReads, pid: number): Promise<number> {
  const cgroup = await read(reads, `/proc/${pid}/cgroup`);
  if (cgroup === undefined || INSTANCE_UNIT.test(cgroup)) return 0;
  const match = /^RssAnon:\s+(\d+) kB$/m.exec((await read(reads, `/proc/${pid}/status`)) ?? "");
  return match ? Number(match[1]) * 1024 : 0;
}

/**
 * Bytes by instance id. An instance whose memory.stat cannot be read has no entry. Each process counts once. The
 * background part is approximate, because processes can share pages.
 */
export async function instanceMemory(
  units: { id: string; cgroup: string }[],
  background: Map<string, number[]>,
  reads: MemoryReads,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const children = units.some((item) => background.get(item.id)?.length) ? await childMap(reads) : undefined;
  const seen = new Set<number>();

  for (const { id, cgroup } of units) {
    const anon = /^anon (\d+)$/m.exec((await read(reads, `/sys/fs/cgroup${cgroup}/memory.stat`)) ?? "");
    if (!anon) continue;
    let total = Number(anon[1]);
    const queue = [...(background.get(id) ?? [])];

    for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      total += await processAnon(reads, pid);
      queue.push(...(children?.get(pid) ?? []));
    }

    out.set(id, total);
  }

  return out;
}
