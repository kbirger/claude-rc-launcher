import type { Observable, SchedulerLike } from "rxjs";
import { join } from "node:path";
import type { Config } from "../config/parse";
import type { NodeEventSink } from "../hosts/nodeTopics";
import type { Instances } from "../instances";
import { NameMemory } from "../sessions/NameMemory";
import type { ProcessReader } from "../sessions/processes";
import { ProcessWatches } from "../sessions/ProcessWatches";
import { SessionCatalog } from "../sessions/SessionCatalog";
import type { SessionCatalogOptions } from "../sessions/SessionCatalog";
import { SessionChains } from "../sessions/SessionChains";
import { SessionIndex } from "../sessions/SessionIndex";
import { SessionMemory } from "../sessions/SessionMemory";
import { defaultTranscriptFs } from "../sessions/transcriptfs";
import type { Timers } from "../shared/timers";
import { replaced } from "./replace";

/** The helpers of the catalog, which a test can replace. */
export interface CatalogHelpers {
  chains: SessionCatalogOptions["chains"];
  nameMemory: SessionCatalogOptions["nameMemory"];
}

/** The session catalog of one app. Each process builds one, so that all its session routes share one name cache. */
export function sessionCatalogFor(cfg: Config, replace: Partial<CatalogHelpers> = {}): SessionCatalog {
  // The node's state folders (certificate, keys, managed hosts) are never served as a touched file.
  const refuseDirs = [cfg.stateDir, cfg.node?.tls.stateDir].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const dir = cfg.node?.tls.stateDir ?? cfg.stateDir;
  const fs = defaultTranscriptFs;
  const chains = replaced(
    replace,
    "chains",
    () => new SessionChains(dir ? join(dir, "session-chains.json") : undefined),
  );
  const nameMemory = replaced(replace, "nameMemory", () => {
    const memory = new NameMemory(dir ? join(dir, "session-names.json") : undefined);
    // The memory looks for dead transcripts in the file system that the catalog reads.
    memory.useFs(fs);

    return memory;
  });

  return new SessionCatalog({ fs, refuseDirs, chains, nameMemory });
}

export interface SessionsDeps {
  cfg: Config;
  instances: Instances;
  processReader: ProcessReader;
  /**
   * Where the index publishes its lists and the process watches their samples. It is set here, so that the first list
   * is never missed. Without it, they go nowhere.
   */
  sink?: NodeEventSink;
  /** The heartbeats of a watcher: `sessions.watch` of the bus of the process. */
  beats: Observable<unknown>;
  /** Publishes one heartbeat on that topic. */
  beat: () => void;
  /** The clock of the poll and of the watch window of the index. Default: realScheduler. */
  pollScheduler?: SchedulerLike;
  /** The timers of the process watches. */
  watchTimers?: Timers;
}

export interface SessionsParts {
  catalog: SessionCatalog;
  /** Not started. Its owner starts it. */
  sessionIndex: SessionIndex;
  /**
   * The heartbeat of a watcher of the sessions: it publishes `sessions.watch`, which the index reads. The index keeps
   * the watch window, so the stop does nothing.
   */
  sessionWatch: { beat(): void; stop(): void };
  /** The memory of the process trees, for the index and the watches. */
  sessionMemory: SessionMemory;
  /** The watches of single process trees. They do nothing until a beat. */
  processWatches: Pick<ProcessWatches, "beat" | "stop">;
}

export function sessionsParts(
  deps: SessionsDeps,
  replace: Partial<SessionsParts & CatalogHelpers> = {},
): SessionsParts {
  const { cfg, instances, processReader, sink, beats, pollScheduler, watchTimers } = deps;
  const catalog = replaced(replace, "catalog", () => sessionCatalogFor(cfg, replace));
  const sessionMemory = replaced(replace, "sessionMemory", () => new SessionMemory({ catalog, reader: processReader }));
  const sessionIndex = replaced(replace, "sessionIndex", () => {
    const index = new SessionIndex({
      instances,
      catalog,
      memory: sessionMemory,
      beats,
      ...(pollScheduler ? { scheduler: pollScheduler } : {}),
      ...(sink ? { sink } : {}),
    });

    return index;
  });
  const timers = watchTimers ? { timers: watchTimers } : {};
  const sessionWatch = replaced(replace, "sessionWatch", () => ({ beat: deps.beat, stop: () => {} }));

  const processWatches = replaced(
    replace,
    "processWatches",
    () =>
      new ProcessWatches({
        instances,
        memory: sessionMemory,
        reader: processReader,
        emit: ({ type: _type, ...payload }) => sink?.publish("processes", payload),
        ...timers,
      }),
  );

  return { catalog, sessionIndex, sessionWatch, sessionMemory, processWatches };
}
