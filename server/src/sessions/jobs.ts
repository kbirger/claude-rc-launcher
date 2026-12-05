import { open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { within } from "../shared/paths";
import { OPEN_READ_NO_FOLLOW } from "./openflags";
import { isRecord, SESSION_ID } from "./transcript";

// The background jobs. Each job keeps `<home>/.claude/jobs/<folder>/state.json` with the session id of the job and, when
// it is attached to Remote Control, `bridgeSessionId`. The instance user owns these files, so they are untrusted: the
// jobs folder must really be inside the real home, a job folder must be a real folder (not a link), no link is followed
// to `state.json`, at most 5000 names are taken from the folder and at most 500 job folders are read, at most 64 KB of
// each file, and only the session id and the bridge id of a job leave this module.

export interface JobsFs {
  /** The names in a folder, one at a time, so that the caller can stop early. `folder` is true only for a real folder (not a link to one). */
  entries(dir: string): AsyncIterable<{ name: string; folder: boolean }>;
  /** At most `max` bytes from the start of the file. */
  readHead(path: string, max: number): Promise<Uint8Array>;
  realpath(path: string): Promise<string>;
}

export interface JobInfo {
  bridgeId?: string;
}

const MAX_BYTES = 64 * 1024;
const MAX_FOLDERS = 500;
/** At most this many names are taken from the jobs folder, of any kind. */
const MAX_ENTRIES = 5000;
const MAX_BRIDGE = 256;

/** Opens without following a final link and without blocking (a FIFO named `state.json` must not hang the node). */
async function readHead(path: string, max: number): Promise<Uint8Array> {
  const fh = await open(path, OPEN_READ_NO_FOLLOW);

  try {
    if (!(await fh.stat()).isFile()) throw new Error("not a file");
    const buf = Buffer.alloc(max);
    let got = 0;

    while (got < max) {
      const { bytesRead } = await fh.read(buf, got, max - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }

    return buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

/** A link reports as a link, not as a folder, so a job folder that is a link (it could lead out of home) is not a folder. */
async function* entries(dir: string): AsyncIterable<{ name: string; folder: boolean }> {
  for await (const dirent of await opendir(dir)) yield { name: dirent.name, folder: dirent.isDirectory() };
}

const defaultFs: JobsFs = { entries, readHead, realpath: (path) => realpath(path) };

/** The real jobs folder, only when it is inside the real home (a link out is refused). Undefined when it cannot be resolved. */
async function jobsDir(fs: JobsFs, home: string): Promise<string | undefined> {
  try {
    const realHome = await fs.realpath(home);
    const dir = await fs.realpath(join(home, ".claude", "jobs"));
    return within(dir, realHome) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** The names of the job folders, at most 500. Links and files are not job folders. Undefined when the listing fails. */
async function jobFolders(fs: JobsFs, dir: string): Promise<string[] | undefined> {
  const names: string[] = [];

  try {
    let seen = 0;

    for await (const { name, folder } of fs.entries(dir)) {
      if (folder) names.push(name);
      if (++seen >= MAX_ENTRIES || names.length >= MAX_FOLDERS) break;
    }
  } catch {
    return undefined;
  }

  return names;
}

/** A bridge id is a string of 1 to MAX_BRIDGE characters. */
function bridgeIdFrom(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_BRIDGE ? value : undefined;
}

/** The session id and the bridge id of a state file, or undefined when the file is missing, bad or too big. */
async function jobOf(fs: JobsFs, path: string): Promise<[string, JobInfo] | undefined> {
  try {
    const bytes = await fs.readHead(path, MAX_BYTES + 1);
    if (bytes.length > MAX_BYTES) return undefined;
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (!isRecord(parsed)) return undefined;
    const { sessionId, bridgeSessionId } = parsed;
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return undefined;
    const bridgeId = bridgeIdFrom(bridgeSessionId);
    return [sessionId, bridgeId === undefined ? {} : { bridgeId }];
  } catch {
    return undefined; // a missing, bad or oversized state file: skip this job
  }
}

/** The jobs under `home`, by session id. A missing or unreadable folder, or one that is not inside the real home, gives an empty map. */
export async function readJobs(home: string, fs: JobsFs = defaultFs): Promise<Map<string, JobInfo>> {
  const out = new Map<string, JobInfo>();
  const dir = await jobsDir(fs, home);
  if (dir === undefined) return out;

  for (const name of (await jobFolders(fs, dir)) ?? []) {
    const job = await jobOf(fs, join(dir, name, "state.json"));
    if (job) out.set(job[0], job[1]);
  }

  return out;
}
