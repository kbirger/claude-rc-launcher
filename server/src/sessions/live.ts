import { open, opendir, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { HostPlatform } from "../shared/HostPlatform";
import { LiveSessionFiles } from "./LiveSessionFiles";
import type { Entry } from "./LiveSessionFiles";
import { OPEN_READ_NO_FOLLOW } from "./openflags";

// The running-session files. Each running Claude Code session keeps `<home>/.claude/sessions/<pid>.json` with its
// session id, its status ("idle" or "busy"), the name the Claude app shows, and `bridgeSessionId` when it is attached
// to Remote Control. The same folder holds `<pid>.<hash>.key` files with a peer token: this module never opens them.
// Only files that end in `.json` are opened, at most 64 KB of each is read, and only the fields of LiveInfo leave it.
// `bridgeId` is the Remote Control connection id. Only InstanceSessions.ts reads it, for the session chain store and
// for the claude.ai address: the raw id stays in the node, and only a checked `https://claude.ai/code/session_<id>`
// address reaches the web. The `entrypoint` of the file goes into LiveProcess, for the stop, and into LiveInfo, for the
// origin. It never reaches the web.
// The instance user owns this folder, so the folder must really be inside home, and the listing is bounded.

/**
 * `nameIsDefault` is true only when the file says `nameSource: "derived"`: Claude Code made the name itself (the folder
 * name and two characters). A missing or unknown `nameSource` counts as a name that someone set.
 */
/** `status` is set only for a known value ("busy" or "idle"). A future value keeps the session live, with no status. */
export interface LiveInfo {
  status?: "busy" | "idle";
  remoteControl: boolean;
  name?: string;
  nameIsDefault?: boolean;
  bridgeId?: string;
  firstSessionId?: string;
  /** True only when the file says `kind: "bg"`: a background session. */
  background?: true;
  /**
   * The `entrypoint` of the file, for example "cli" or "sdk-cli". InstanceSessions.ts reads it for the origin (a child
   * of a Remote Control server has "sdk-cli"). It never reaches the web.
   */
  entrypoint?: string;
}
export interface LiveFs {
  /** The names in a folder, one at a time, so that the caller can stop early. */
  entries(dir: string): AsyncIterable<string>;
  /** At most `max` bytes from the start of the file. */
  readHead(path: string, max: number): Promise<Uint8Array>;
  realpath(path: string): Promise<string>;
}
/** Reads from /proc that tell a running process from a reused pid. Each gives undefined when it cannot be read. */
export interface ProcReads {
  /** Field 22 of /proc/<pid>/stat (start time in clock ticks). "gone" when /proc is readable and has no such pid. */
  startTime(pid: number): Promise<string | undefined>;
  /** The content of /etc/machine-id. */
  machineId(): Promise<string | undefined>;
  /** The pid namespace inode of this process, from `readlink /proc/self/ns/pid` ("pid:[4026532689]" gives "4026532689"). */
  pidNamespace(): Promise<string | undefined>;
  /**
   * The id of the first session of the process, or undefined. The process keeps the folder
   * `/tmp/claude-<uid>/<project>/<first session id>/tasks` open for its whole life (an entry of /proc/<pid>/fd).
   * Claude Code internals: it can change with a version, and then this gives undefined.
   */
  firstSession(pid: number): Promise<string | undefined>;
}

const TASKS_LINK =
  /^\/tmp\/claude-\d+\/[^/]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/tasks(?: \(deleted\))?$/;
const MAX_FDS = 512;

/** Opens without following a final link and without blocking (a FIFO named `x.json` must not hang the node). */
async function readHead(path: string, max: number): Promise<Uint8Array> {
  const fh = await open(path, OPEN_READ_NO_FOLLOW);

  try {
    if (!(await fh.stat()).isFile()) throw new Error("not a file");
    const buf = Buffer.alloc(max);
    let got = 0;

    while (got < max) {
      const fileReadResult = await fh.read(buf, got, max - got, got);
      if (fileReadResult.bytesRead === 0) break;
      got += fileReadResult.bytesRead;
    }

    return buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

async function* entries(dir: string): AsyncIterable<string> {
  // opendir reads the folder in batches: breaking out of the loop closes it, and the rest is never read.
  for await (const dirent of await opendir(dir)) yield dirent.name;
}

const defaultFs: LiveFs = { entries, readHead, realpath: (path) => realpath(path) };

/** Field 22 of a /proc/<pid>/stat line. The name (field 2) can hold spaces and ")", so count after the LAST ")". */
export function statStartTime(line: string): string | undefined {
  const position = line.lastIndexOf(")");
  if (position === -1) return undefined;
  const part = line
    .slice(position + 1)
    .trim()
    .split(/\s+/)[19];
  return part && /^\d+$/.test(part) ? part : undefined;
}

/** The session id in the target of one open file of a process, or undefined when it is another kind of file. */
async function tasksSessionOf(pid: number, fd: string): Promise<string | undefined> {
  try {
    return TASKS_LINK.exec(await readlink(`/proc/${pid}/fd/${fd}`))?.[1];
  } catch {
    return undefined; // the descriptor closed
  }
}

const linuxProc: ProcReads = {
  async startTime(pid) {
    try {
      return statStartTime(await readFile(`/proc/${pid}/stat`, "utf8"));
    } catch {
      // No entry for the pid: gone, but only when /proc itself works.
      try {
        await readFile("/proc/self/stat", "utf8");
        return "gone";
      } catch {
        return undefined;
      }
    }
  },
  async machineId() {
    try {
      const id = (await readFile("/etc/machine-id", "utf8")).trim();
      return /^[0-9a-f]+$/.test(id) ? id : undefined;
    } catch {
      return undefined;
    }
  },
  async firstSession(pid) {
    try {
      const fds = (await readdir(`/proc/${pid}/fd`)).slice(0, MAX_FDS);

      for (const fd of fds) {
        const sessionId = await tasksSessionOf(pid, fd);
        if (sessionId !== undefined) return sessionId;
      }
    } catch {
      // another user's process, or no /proc entry
    }

    return undefined;
  },
  async pidNamespace() {
    try {
      return /^pid:\[(\d+)\]$/.exec(await readlink("/proc/self/ns/pid"))?.[1];
    } catch {
      return undefined;
    }
  },
};
const noProc: ProcReads = {
  startTime: () => Promise.resolve(undefined),
  machineId: () => Promise.resolve(undefined),
  pidNamespace: () => Promise.resolve(undefined),
  firstSession: () => Promise.resolve(undefined),
};

/** True when the process exists. EPERM means it exists but belongs to another user. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The live entries under `home`, one per valid `.json` file, in folder order. A missing or unreadable folder, or a
 * sessions folder whose real place is not inside the real home (a link out), gives none.
 * Liveness on Linux: the start time in /proc must equal the file's `procStart` (a reused pid has another start time),
 * and the file's `pidDomain` must name this machine and this pid namespace. A value that cannot be read is not a
 * reason to skip. Without /proc (and on Windows) `kill(pid, 0)` decides.
 */
async function liveEntries(options: {
  home: string;
  fs?: LiveFs;
  alive?: (pid: number) => boolean;
  proc?: ProcReads;
  host?: HostPlatform;
  /** False leaves out `firstSessionId`, which needs a search of the open files of each process. */
  chain?: boolean;
}): Promise<Entry[]> {
  const files = new LiveSessionFiles({
    fs: options.fs ?? defaultFs,
    alive: options.alive ?? pidAlive,
    proc: options.proc ?? ((options.host ?? HostPlatform.current()).procfs ? linuxProc : noProc),
    chain: options.chain !== false,
  });
  return files.entries(options.home);
}

/** The newest entry per session id (a later file wins only with a strictly newer `updatedAt`). */
function newest(list: Entry[]): Map<string, Entry> {
  const out = new Map<string, Entry>();

  for (const entry of list) {
    const prev = out.get(entry.sessionId);
    if (!prev || entry.updatedAt > prev.updatedAt) out.set(entry.sessionId, entry);
  }

  return out;
}

/** The running sessions under `home`, by session id. The socket path never leaves this module through this function. */
export async function readLiveSessions(options: {
  home: string;
  fs?: LiveFs;
  alive?: (pid: number) => boolean;
  proc?: ProcReads;
  host?: HostPlatform;
}): Promise<Map<string, LiveInfo>> {
  const result = new Map<string, LiveInfo>();
  for (const [id, entry] of newest(await liveEntries(options))) result.set(id, entry.info);
  return result;
}

/**
 * The `messagingSocketPath` of the newest live file of a session, or undefined (no live session, no path, or a path that
 * is not a string, not absolute, over 1024 characters, or holds a NUL). It applies the same checks as readLiveSessions.
 * The path stays inside the server: it is not part of LiveInfo.
 */
export async function findSessionSocket(options: {
  home: string;
  sessionId: string;
  fs?: LiveFs;
  alive?: (pid: number) => boolean;
  proc?: ProcReads;
  host?: HostPlatform;
}): Promise<string | undefined> {
  return newest(await liveEntries(options)).get(options.sessionId)?.socketPath;
}

/** The live process of a session, for the code that stops it. It stays inside the server. */
export interface LiveProcess {
  pid: number;
  procStart?: string;
  kind: "interactive" | "bg" | "other";
  /** The `entrypoint` of the session file, for example "cli" or "sdk-cli". A child of a Remote Control server has "sdk-cli". */
  entrypoint?: string;
  status?: "busy" | "idle";
  remoteControl: boolean;
}

/** The pid, start time, kind and entrypoint of the newest live file of a session, or undefined. Same checks as readLiveSessions. */
export async function findSessionProcess(options: {
  home: string;
  sessionId: string;
  fs?: LiveFs;
  alive?: (pid: number) => boolean;
  proc?: ProcReads;
  host?: HostPlatform;
}): Promise<LiveProcess | undefined> {
  const entry = newest(await liveEntries(options)).get(options.sessionId);
  if (!entry) return undefined;
  const out: LiveProcess = { pid: entry.pid, kind: entry.kind, remoteControl: entry.info.remoteControl };
  if (entry.procStart !== undefined) out.procStart = entry.procStart;
  if (entry.info.entrypoint !== undefined) out.entrypoint = entry.info.entrypoint;
  if (entry.info.status !== undefined) out.status = entry.info.status;
  return out;
}

interface ProcessListOptions {
  home: string;
  fs?: LiveFs;
  alive?: (pid: number) => boolean;
  proc?: ProcReads;
  host?: HostPlatform;
}

/** The process of a live session, as the list functions give it. */
export interface ListedProcess {
  sessionId: string;
  pid: number;
  procStart?: string;
}

/** The newest live file of each session that `keep` takes. */
async function listProcesses(options: ProcessListOptions, keep: (entry: Entry) => boolean): Promise<ListedProcess[]> {
  // The callers need no session chain.
  return [...newest(await liveEntries({ ...options, chain: false })).values()].filter(keep).map((entry) => ({
    sessionId: entry.sessionId,
    pid: entry.pid,
    ...(entry.procStart === undefined ? {} : { procStart: entry.procStart }),
  }));
}

/** The process of each live background session under `home`, one per session id. Same checks as readLiveSessions. */
export function listBackgroundProcesses(options: ProcessListOptions): Promise<ListedProcess[]> {
  return listProcesses(options, (entry) => entry.kind === "bg");
}

/** The process of each live session under `home`, of every kind, one per session id. Same checks as readLiveSessions. */
export function listSessionProcesses(options: ProcessListOptions): Promise<ListedProcess[]> {
  return listProcesses(options, () => true);
}
