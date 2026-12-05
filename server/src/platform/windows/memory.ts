// The memory of each instance on Windows: the private bytes of its process tree, plus those of its background sessions.
// A process whose parent ended is not in a tree. `bun:ffi` loads inside the function, so this file imports on Linux.
// The structure offsets below are for 64-bit Windows.

export interface WinProcess {
  pid: number;
  ppid: number;
  /** The program file, such as `node.exe` (`szExeFile`). */
  name: string;
  /** The creation time as a FILETIME. */
  created: bigint;
  privateBytes: number;
}

const TH32CS_SNAPPROCESS = 2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ENTRY_BYTES = 568; // PROCESSENTRY32W: the pid at 8, the parent pid at 32, szExeFile at 44
const NAME_START = 44;
const NAME_END = NAME_START + 520; // MAX_PATH UTF-16 units
const COUNTERS_BYTES = 80; // PROCESS_MEMORY_COUNTERS_EX: PrivateUsage at 72
const INVALID_HANDLE = 0xffffffffffffffffn;

/** Loads once and gives the same value after that. */
export function once<Value>(load: () => Promise<Value>): () => Promise<Value> {
  let value: Promise<Value> | undefined;
  return () => (value ??= load());
}

// One load for the life of the node: a load for each sample would keep growing.
export const kernel32 = once(async () => {
  const { dlopen, ptr } = await import("bun:ffi");
  const { symbols } = dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
    Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    K32GetProcessMemoryInfo: { args: ["u64", "ptr", "u32"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  });
  return { k32: symbols, ptr };
});

type Kernel32 = Awaited<ReturnType<typeof kernel32>>;

/** The times and the private bytes of one process, or undefined when it cannot be opened or read. */
function readProcess({ k32, ptr }: Kernel32, pid: number): { created: bigint; privateBytes: number } | undefined {
  const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return undefined;

  try {
    const times = Buffer.alloc(32);
    const counters = Buffer.alloc(COUNTERS_BYTES);
    counters.writeUInt32LE(COUNTERS_BYTES, 0);
    const timed = k32.GetProcessTimes(handle, ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24));
    if (!timed || !k32.K32GetProcessMemoryInfo(handle, ptr(counters), COUNTERS_BYTES)) return undefined;
    return { created: times.readBigUInt64LE(0), privateBytes: Number(counters.readBigUInt64LE(72)) };
  } finally {
    k32.CloseHandle(handle);
  }
}

/** `szExeFile` of the entry, cut at the first NUL. */
function exeName(entry: Buffer): string {
  const text = entry.toString("utf16le", NAME_START, NAME_END);
  const end = text.indexOf("\0");
  return end === -1 ? text : text.slice(0, end);
}

/**
 * Opens `pid` for queries and gives the handle to `use`, which must not keep it: the handle is closed when `use`
 * returns. With `created`, the process must still have that creation time, so a pid that Windows gave out again gives
 * undefined. Undefined too when the process cannot be opened.
 */
export async function withProcess<Value>(
  pid: number,
  created: bigint | undefined,
  use: (handle: bigint) => Value | undefined,
): Promise<Value | undefined> {
  const { k32, ptr } = await kernel32();
  const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return undefined;

  try {
    if (created !== undefined) {
      const times = Buffer.alloc(32);
      const timed = k32.GetProcessTimes(handle, ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24));
      if (!timed || times.readBigUInt64LE(0) !== created) return undefined;
    }

    return use(handle);
  } finally {
    k32.CloseHandle(handle);
  }
}

/** One snapshot of the processes that this account can open. A process that cannot be opened is left out. */
export async function processSnapshot(): Promise<WinProcess[]> {
  const library = await kernel32();
  const { k32, ptr } = library;
  const snapshot = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot === INVALID_HANDLE) throw new Error("CreateToolhelp32Snapshot failed");
  const out: WinProcess[] = [];

  try {
    const entry = Buffer.alloc(ENTRY_BYTES);
    entry.writeUInt32LE(ENTRY_BYTES, 0);

    for (let more = k32.Process32FirstW(snapshot, ptr(entry)); more; more = k32.Process32NextW(snapshot, ptr(entry))) {
      const pid = entry.readUInt32LE(8);
      const found = readProcess(library, pid);
      if (found) out.push({ pid, ppid: entry.readUInt32LE(32), name: exeName(entry), ...found });
    }
  } finally {
    k32.CloseHandle(snapshot);
  }

  return out;
}

/**
 * Bytes by instance id. `roots` holds the server process of each running instance. An instance whose root is not in the
 * snapshot has no entry. Each process counts once. A child that is older than its parent has a reused parent pid.
 */
export function treeMemory(
  processes: WinProcess[],
  roots: Map<string, number>,
  background: Map<string, { pid: number; procStart?: string }[]>,
): Map<string, number> {
  const byPid = new Map(processes.map((item) => [item.pid, item]));
  const children = new Map<number, WinProcess[]>();
  for (const item of processes) children.set(item.ppid, [...(children.get(item.ppid) ?? []), item]);
  const seen = new Set<number>();

  const sum = (start: number): number => {
    let total = 0;
    const queue = [start];

    for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
      const item = byPid.get(pid);
      if (!item || seen.has(pid)) continue;
      seen.add(pid);
      total += item.privateBytes;
      for (const child of children.get(pid) ?? []) if (child.created >= item.created) queue.push(child.pid);
    }

    return total;
  };

  // A pid counts only with the start time of its live file: Windows gives the pid of a dead process out again.
  const named = (list: { pid: number; procStart?: string }[]): number =>
    list
      .filter(({ pid, procStart }) => procStart !== undefined && String(byPid.get(pid)?.created) === procStart)
      .reduce((value, { pid }) => value + sum(pid), 0);

  const out = new Map<string, number>();
  // All instance trees first: a background process inside one belongs to that tree.
  for (const [id, pid] of roots) if (byPid.has(pid)) out.set(id, sum(pid));

  for (const [id, list] of background) {
    const total = out.get(id);
    if (total !== undefined) out.set(id, total + named(list));
  }

  return out;
}
