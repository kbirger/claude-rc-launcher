import { join } from "node:path";
import { within } from "../shared/paths";
import type { LiveFs, LiveInfo, ProcReads } from "./live";
import { isRecord } from "./transcript";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BYTES = 64 * 1024;
/** At most this many `.json` files are opened. */
const MAX_FILES = 500;
/** At most this many names are taken from the folder, of any kind. */
const MAX_ENTRIES = 5000;
const MAX_NAME = 1024;
const MAX_BRIDGE = 256;
const MAX_ENTRYPOINT = 64;
const MAX_SOCKET_PATH = 1024;
/** `linux:<machine id>:pid:[<pid namespace inode>]`, for example "linux:9b88...cc:pid:[4026532689]". */
const PID_DOMAIN = /^linux:([0-9a-f]+):pid:\[(\d+)\]$/;

/** One valid session file of a running process. */
export interface Entry {
  sessionId: string;
  info: LiveInfo;
  updatedAt: number;
  socketPath?: string;
  pid: number;
  procStart?: string;
  kind: "interactive" | "bg" | "other";
}

/** What `LiveSessionFiles` needs from the machine. */
export interface LiveDeps {
  fs: LiveFs;
  alive: (pid: number) => boolean;
  proc: ProcReads;
  /** False leaves out `firstSessionId`, which needs a search of the open files of each process. */
  chain: boolean;
}

/** The machine id and the pid namespace of this process. A value that could not be read is undefined. */
interface HostIds {
  machine?: string;
  namespace?: string;
}

interface Identity {
  pid: number;
  sessionId: string;
}

/** The socket path of a session file, only when it is a usable absolute path (a string, under 1025 characters, no NUL). */
function socketOf(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > MAX_SOCKET_PATH || value.includes("\0"))
    return undefined;
  return value;
}

/** The pid and the session id of a file, only when the pid matches the file name `<pid>.json` and the id is a UUID. */
function identityOf(record: Record<string, unknown>, fileName: string): Identity | undefined {
  const { pid, sessionId } = record;
  // pid 0 and negative pids name process groups, and kill(0) or kill(-1) would succeed.
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || fileName !== `${pid}.json`) return undefined;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return undefined;
  return { pid, sessionId };
}

/** False only when the machine id or the namespace of the file is known to differ from this process. */
function onThisHost(pidDomain: unknown, ids: HostIds): boolean {
  if (typeof pidDomain !== "string") return true;
  const match = PID_DOMAIN.exec(pidDomain);
  if (!match) return true;
  const differs = (known: string | undefined, claimed: string | undefined) => known !== undefined && claimed !== known;
  return !differs(ids.machine, match[1]) && !differs(ids.namespace, match[2]);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function textUpTo(value: unknown, max: number): string | undefined {
  return hasText(value) && value.length <= max ? value : undefined;
}

function statusOf(value: unknown): Pick<LiveInfo, "status"> {
  return value === "busy" || value === "idle" ? { status: value } : {};
}

function nameOf(value: unknown): Pick<LiveInfo, "name"> {
  const name = textUpTo(value, MAX_NAME);
  return name === undefined ? {} : { name };
}

function bridgeIdOf(value: unknown): Pick<LiveInfo, "bridgeId"> {
  const bridgeId = textUpTo(value, MAX_BRIDGE);
  return bridgeId === undefined ? {} : { bridgeId };
}

function entrypointOf(value: unknown): Pick<LiveInfo, "entrypoint"> {
  const entrypoint = textUpTo(value, MAX_ENTRYPOINT);
  return entrypoint === undefined ? {} : { entrypoint };
}

/** Only a different id says anything: the first session of the process, when this file names a later one. */
function firstSessionOf(first: string | undefined, sessionId: string): Pick<LiveInfo, "firstSessionId"> {
  return first !== undefined && first !== sessionId ? { firstSessionId: first } : {};
}

/** Claude Code made the name itself only when the file says `nameSource: "derived"`. */
function nameIsDefaultOf(info: Pick<LiveInfo, "name">, nameSource: unknown): Pick<LiveInfo, "nameIsDefault"> {
  return info.name !== undefined && nameSource === "derived" ? { nameIsDefault: true } : {};
}

/** Only the fields of LiveInfo leave this module: the other fields of the file are never copied. */
function liveInfoOf(record: Record<string, unknown>, sessionId: string, first: string | undefined): LiveInfo {
  const name = nameOf(record.name);
  return {
    remoteControl: hasText(record.bridgeSessionId),
    ...statusOf(record.status),
    ...name,
    ...bridgeIdOf(record.bridgeSessionId),
    ...firstSessionOf(first, sessionId),
    ...nameIsDefaultOf(name, record.nameSource),
    ...(record.kind === "bg" ? { background: true } : {}),
    ...entrypointOf(record.entrypoint),
  };
}

function updatedAtOf(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function kindOf(value: unknown): Entry["kind"] {
  return value === "interactive" || value === "bg" ? value : "other";
}

/**
 * Reads the running-session files under a home folder. It applies the limits on the number of names, the number of files
 * and the size of a file, and the liveness checks, so that no other module opens these files.
 */
export class LiveSessionFiles {
  constructor(private readonly deps: LiveDeps) {}

  /**
   * The live entries under `home`, one per valid `.json` file, in folder order. A missing or unreadable folder, or a
   * sessions folder whose real place is not inside the real home (a link out), gives none.
   */
  async entries(home: string): Promise<Entry[]> {
    const dir = await this.sessionsDir(home);
    if (dir === undefined) return [];
    const names = await this.jsonNames(dir);
    if (names === undefined) return [];
    const ids = await this.hostIds(names.length > 0);
    const out: Entry[] = [];

    for (const name of names) {
      const entry = await this.entryOf(dir, name, ids);
      if (entry) out.push(entry);
    }

    return out;
  }

  private async sessionsDir(home: string): Promise<string | undefined> {
    try {
      // O_NOFOLLOW covers only the final name: a link at .claude or .claude/sessions is caught here.
      const realHome = await this.deps.fs.realpath(home);
      const dir = await this.deps.fs.realpath(join(home, ".claude", "sessions"));
      return within(dir, realHome) ? dir : undefined;
    } catch {
      return undefined;
    }
  }

  /** The `.json` names of the folder, or undefined when the listing fails. */
  private async jsonNames(dir: string): Promise<string[] | undefined> {
    const names: string[] = [];

    try {
      let seen = 0;

      for await (const name of this.deps.fs.entries(dir)) {
        // Filter before any open: a `.key` file is never touched.
        if (name.endsWith(".json")) names.push(name);
        if (++seen >= MAX_ENTRIES || names.length >= MAX_FILES) break;
      }
    } catch {
      return undefined;
    }

    return names;
  }

  private async hostIds(needed: boolean): Promise<HostIds> {
    if (!needed) return {};
    const [machine, namespace] = await Promise.all([this.deps.proc.machineId(), this.deps.proc.pidNamespace()]);
    return { machine, namespace };
  }

  private async readRecord(path: string): Promise<Record<string, unknown> | undefined> {
    try {
      const bytes = await this.deps.fs.readHead(path, MAX_BYTES + 1);
      if (bytes.length > MAX_BYTES) return undefined;
      const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** The entry of one file, or undefined when the file is not valid or its process is not this one. */
  private async entryOf(dir: string, name: string, ids: HostIds): Promise<Entry | undefined> {
    const record = await this.readRecord(join(dir, name));
    if (!record) return undefined;
    const identity = identityOf(record, name);
    if (!identity || !onThisHost(record.pidDomain, ids)) return undefined;
    if (!(await this.isRunning(identity.pid, record.procStart))) return undefined;
    const first = this.deps.chain ? await this.deps.proc.firstSession(identity.pid) : undefined;
    return {
      sessionId: identity.sessionId,
      info: liveInfoOf(record, identity.sessionId, first),
      updatedAt: updatedAtOf(record.updatedAt),
      socketPath: socketOf(record.messagingSocketPath),
      pid: identity.pid,
      procStart: typeof record.procStart === "string" ? record.procStart : undefined,
      kind: kindOf(record.kind),
    };
  }

  /**
   * On Linux the start time in /proc must equal the `procStart` of the file (a reused pid has another start time). A
   * value that cannot be read is not a reason to skip. Without /proc (and on Windows) `kill(pid, 0)` decides.
   */
  private async isRunning(pid: number, procStart: unknown): Promise<boolean> {
    const start = await this.deps.proc.startTime(pid);
    if (start === "gone") return false;
    if (start === undefined) return this.deps.alive(pid);
    return typeof procStart !== "string" || procStart === start;
  }
}
