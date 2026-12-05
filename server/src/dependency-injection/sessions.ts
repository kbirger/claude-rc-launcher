import { join } from "node:path";
import type { Config } from "../config/parse";
import type { Instances } from "../instances";
import { NameMemory } from "../sessions/NameMemory";
import type { ProcessReader } from "../sessions/processes";
import { SessionCatalog } from "../sessions/SessionCatalog";
import type { SessionCatalogOptions } from "../sessions/SessionCatalog";
import { SessionChains } from "../sessions/SessionChains";
import { SessionIndex } from "../sessions/SessionIndex";
import type { SessionsEvent } from "../sessions/SessionIndex";
import { SessionMemory } from "../sessions/SessionMemory";
import { defaultTranscriptFs } from "../sessions/transcriptfs";
import { WatchFlag } from "../sessions/WatchFlag";
import { PollSource } from "../shared/PollSource";
import type { ChangeSource, Timers } from "../shared/PollSource";
import { replaced } from "./replace";

/** The helpers of the catalog and the poll source of the index, which a test can replace. */
export interface CatalogHelpers {
  chains: SessionCatalogOptions["chains"];
  nameMemory: SessionCatalogOptions["nameMemory"];
  sessionSource: ChangeSource;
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
  /** The subscriber of the index. It subscribes here, so that it never misses the first event. */
  onEvent?: (event: SessionsEvent) => void;
  source?: ChangeSource;
  watchTimers?: Timers;
}

export interface SessionsParts {
  catalog: SessionCatalog;
  /** Not started. Its owner starts it. */
  sessionIndex: SessionIndex;
  /** The heartbeat window of a watcher of the sessions. */
  sessionWatch: WatchFlag;
}

export function sessionsParts(
  deps: SessionsDeps,
  replace: Partial<SessionsParts & CatalogHelpers> = {},
): SessionsParts {
  const { cfg, instances, processReader, onEvent, source, watchTimers } = deps;
  const catalog = replaced(replace, "catalog", () => sessionCatalogFor(cfg, replace));
  const sessionIndex = replaced(replace, "sessionIndex", () => {
    const index = new SessionIndex({
      instances,
      catalog,
      memory: new SessionMemory({ catalog, reader: processReader }),
      source: replaced(replace, "sessionSource", () => source ?? new PollSource({})),
    });
    if (onEvent) index.subscribe(onEvent);

    return index;
  });
  const timers = watchTimers ? { timers: watchTimers } : {};
  const sessionWatch = replaced(replace, "sessionWatch", () => new WatchFlag({ target: sessionIndex, ...timers }));

  return { catalog, sessionIndex, sessionWatch };
}
