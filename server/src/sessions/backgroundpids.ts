// Which processes are the background sessions of each instance. The memory of an instance includes them.
import { join } from "node:path";
import { listBackgroundProcesses } from "./live";
import type { ProcReads } from "./live";
import { scan } from "./scan";
import { defaultTranscriptFs } from "./transcriptfs";
import type { TranscriptFs } from "./transcriptfs";

export interface BackgroundTargetFolder {
  id: string;
  path: string;
  home: string;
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
  const fs = deps.fs ?? defaultTranscriptFs;
  const homes = new Map<string, Promise<{ sessionId: string; pid: number; procStart?: string }[]>>();
  // The names in the projects folder of each home, read once for all instances and sessions of that home.
  const listings = new Map<string, Promise<string[]>>();
  const sessions = new Set<string>();
  const pids = new Set<number>();
  const out = new Map<string, { pid: number; procStart?: string }[]>();

  for (const target of [...targets].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))) {
    let running = homes.get(target.home);

    if (!running) {
      running = listBackgroundProcesses({ home: target.home, proc: deps.proc, alive: deps.alive }).catch(() => []);
      homes.set(target.home, running);
    }

    for (const { sessionId, ...proc } of await running) {
      const { pid } = proc;
      if (sessions.has(sessionId) || pids.has(pid)) continue;
      let listing = listings.get(target.home);

      if (!listing) {
        listing = fs.readdir(join(target.home, ".claude", "projects")).catch(() => []);
        listings.set(target.home, listing);
      }

      const projects = await listing;
      const found = await scan({ home: target.home, path: target.path, fs, only: sessionId, projects }).catch(() => []);
      if (found.length === 0) continue;
      sessions.add(sessionId);
      pids.add(pid);
      out.set(target.id, [...(out.get(target.id) ?? []), proc]);
    }
  }

  return out;
}
