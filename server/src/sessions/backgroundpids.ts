// Which processes are the background sessions of each instance. The memory of an instance includes them.
import { join } from "node:path";
import { listBackgroundProcesses } from "./live";
import type { ProcReads } from "./live";
import { scan } from "./scan";
import { defaultTranscriptFs } from "./transcriptfs";
import type { TranscriptFs } from "./transcriptfs";

/** The value of `key`, loaded at the first ask. */
function cached<Value>(values: Map<string, Value>, key: string, load: () => Value): Value {
  const found = values.get(key);
  if (found !== undefined) return found;
  const value = load();
  values.set(key, value);
  return value;
}

export interface BackgroundTargetFolder {
  id: string;
  path: string;
  home: string;
}

function addTo<Value>(lists: Map<string, Value[]>, key: string, value: Value): void {
  lists.set(key, [...(lists.get(key) ?? []), value]);
}

/** Answers whether the transcript of a session is in the folder of an instance. */
function transcriptLookup(fs: TranscriptFs = defaultTranscriptFs) {
  // The names in the projects folder of each home, read once for all instances and sessions of that home.
  const listings = new Map<string, Promise<string[]>>();

  return async (target: BackgroundTargetFolder, sessionId: string): Promise<boolean> => {
    const projects = await cached(listings, target.home, () =>
      fs.readdir(join(target.home, ".claude", "projects")).catch(() => []),
    );
    const found = await scan({ home: target.home, path: target.path, fs, only: sessionId, projects }).catch(() => []);
    return found.length > 0;
  };
}

/**
 * The process ids of the live background sessions, by instance id. A session belongs to the instance whose folder holds
 * its transcript (the lookup of the session list, for one id). Each session id and each pid counts once, for the first
 * instance by id. A home or a folder that cannot be read gives nothing.
 */
export async function backgroundPids(
  targets: BackgroundTargetFolder[],
  deps: { fs?: TranscriptFs; proc?: ProcReads; alive?: (pid: number) => boolean } = {},
): Promise<Map<string, { pid: number; procStart?: string }[]>> {
  const holdsTranscript = transcriptLookup(deps.fs);
  const homes = new Map<string, Promise<{ sessionId: string; pid: number; procStart?: string }[]>>();
  const sessions = new Set<string>();
  const pids = new Set<number>();
  const out = new Map<string, { pid: number; procStart?: string }[]>();

  for (const target of [...targets].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))) {
    const running = cached(homes, target.home, () =>
      listBackgroundProcesses({ home: target.home, proc: deps.proc, alive: deps.alive }).catch(() => []),
    );

    for (const { sessionId, ...proc } of await running) {
      const { pid } = proc;
      if (sessions.has(sessionId) || pids.has(pid)) continue;
      if (!(await holdsTranscript(target, sessionId))) continue;
      sessions.add(sessionId);
      pids.add(pid);
      addTo(out, target.id, proc);
    }
  }

  return out;
}
