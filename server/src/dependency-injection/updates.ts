import type { Config } from "../config/parse";
import type { HostRegistry } from "../hosts/HostRegistry";
import type { HubBus } from "../hosts/hubTopics";
import { nodeProbe } from "../hosts/nodeprobe";
import type { NodeEventSink } from "../hosts/nodeTopics";
import type { PlatformDriver } from "../platform/driver";
import type { Presence } from "../shared/presence";
import type { Timers } from "../shared/timers";
import { VERSION } from "../shared/version";
import type { ClientVersionsLookup, Updater, UpdateHooks, UpdateTracker } from "../updates";
import { HubEventsService } from "../updates/HubEventsService";
import { updateJournal } from "../updates/journal";
import { createLatestRelease } from "../updates/latest";
import { createReleaseList } from "../updates/releaselist";
import { createUpdateTracker } from "../updates/tracker";
import { UpdateHistory } from "../updates/UpdateHistory";
import { UpdateLog } from "../updates/UpdateLog";
import type { UpdateEntry } from "../updates/UpdateRecord";
import { UpdateRecord } from "../updates/UpdateRecord";
import { replaced } from "./replace";

export type StepEvent = Parameters<NonNullable<UpdateHooks["onStep"]>>[0];

/** The entry at a new step. The detail of the step before never stays. */
function withStep(base: UpdateEntry, step: string, detail: string | undefined): UpdateEntry {
  const { stepDetail: _drop, ...rest } = base;
  return { ...rest, step, ...(detail !== undefined ? { stepDetail: detail } : {}) };
}

/** Writes a step into the entry of a host while that entry runs; a settled or missing entry is left alone. `stepDetail` is `client` or `detail`, cut to 200 characters. */
export function stepWriter(record: UpdateRecord): (host: string, value: StepEvent) => void {
  return (host, event) => {
    const detail = (event.client ?? event.detail)?.slice(0, 200);
    const base = record.list().find((updateEntry) => updateEntry.host === host);
    if (base?.status !== "running") return;
    if (base.step === event.step && base.stepDetail === detail) return; // nothing changed: no write, no broadcast
    void record
      .setIf(withStep(base, event.step, detail), (cur) => cur?.status === "running" && cur.startedAt === base.startedAt)
      .catch((err: unknown) => {
        console.error(`cannot record the update step of ${host}: ${err instanceof Error ? err.message : String(err)}`);
      });
  };
}

/** Both listeners come before `reconcileHub`, so that the settle of a hub update after its restart is also journaled and kept. */
function listenToUpdateOutcomes(bus: Pick<HubBus, "subscribe">, history: UpdateHistory, updateLog: UpdateLog): void {
  bus.subscribe(
    "update.entry",
    updateJournal((line, level) => {
      console[level](line);
    }),
  );
  bus.subscribe("update.entry", (updateEntry) => {
    if (updateEntry.status === "running") return;
    history.add(updateEntry, updateLog.get(updateEntry.host)).catch((err: unknown) => {
      console.error(`cannot write the update history: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}

/** A machine whose update still waited for authentik says how that ended: the entry loses its warning or gets the error. */
function listenToAuthentikChecks(bus: Pick<HubBus, "subscribe">, record: UpdateRecord): void {
  bus.subscribe("node.authentik.check", ({ host, value }) => {
    record.finishAuthentikCheck(host, value).catch((err: unknown) => {
      console.error(`cannot record the authentik check: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}

/** The update state that a hub reads from disk. A test hub can have none. */
export interface UpdateState {
  updateLog: UpdateLog | undefined;
  record: UpdateRecord | undefined;
  history: UpdateHistory | undefined;
}

export async function loadUpdateState(cfg: Config, bus: HubBus): Promise<Required<UpdateState>> {
  const updateLog = new UpdateLog({ bus });
  const record = await UpdateRecord.load({ stateDir: cfg.stateDir, bus });
  const history = await UpdateHistory.load({ stateDir: cfg.stateDir });
  listenToUpdateOutcomes(bus, history, updateLog);
  listenToAuthentikChecks(bus, record);
  // A hub update that restarted this process is settled before the first request.
  await record.reconcileHub(VERSION);
  await record.markStaleRunning();

  return { updateLog, record, history };
}

export interface UpdatesDeps extends UpdateState {
  driver: PlatformDriver;
  registry: HostRegistry;
  presence: { list(): Presence[] } | undefined;
  /** Gives the changes of the update entries, the update lines and the presence. */
  bus: HubBus;
  probeTimeoutMs?: number;
  keepaliveMs?: number;
  /** The timers of the keepalive of the hub stream. Default: real timers. */
  streamTimers?: Timers | undefined;
  /** Where the hub updater publishes its steps: the hub bus, as the host `local`. */
  localSink: NodeEventSink;
}

export interface UpdatesParts {
  /** Writes a step of an update into the record. Without a record it does nothing. */
  writeStep: (host: string, value: StepEvent) => void;
  update: Updater | undefined;
  clientVersions: ClientVersionsLookup | undefined;
  latest: ReturnType<typeof createLatestRelease> | undefined;
  releaseList: ReturnType<typeof createReleaseList> | undefined;
  /** stop() aborts it, so that the update tracker ends its waits for nodes. */
  stopping: { signal: AbortSignal | undefined; abort: () => void };
  tracking:
    { record: UpdateRecord; tracker: UpdateTracker; probe: (host: string) => Promise<string | undefined> } | undefined;
  events: HubEventsService | undefined;
}

/** One updater for the process: it holds the lock that refuses a second update while one runs. */
function hubUpdater({ driver, updateLog, localSink }: UpdatesDeps): Updater {
  return driver.updater({
    onStep: (event) => {
      if (event.step === "downloading") updateLog?.clear("local");
      // The step goes on the hub bus as a step of the host `local`, as the step of a node does.
      localSink.publish("step", event);
    },
    onLog: (line) => {
      updateLog?.add("local", line);
    },
    onAuthentikCheck: (result) => {
      localSink.publish("authentik.check", result);
    },
  });
}

/** A release lookup that warns with a tag. It reads `fetch` now, and calls it only when somebody asks. */
const releaseIo = (tag: string) => ({
  fetch: globalThis.fetch,
  onError: (item: string) => {
    console.warn(`[${tag}] ${item}`);
  },
});

function abortable(): UpdatesParts["stopping"] {
  const controller = new AbortController();

  return {
    signal: controller.signal,
    abort: () => {
      controller.abort();
    },
  };
}

type Tracked = Pick<UpdatesParts, "stopping">;

function trackingFor(deps: UpdatesDeps, { stopping }: Tracked): UpdatesParts["tracking"] {
  const { record, registry, bus, probeTimeoutMs } = deps;
  if (!record) return undefined;
  const probe = nodeProbe(registry, probeTimeoutMs);

  return {
    record,
    tracker: createUpdateTracker({
      record,
      hubVersion: VERSION,
      probe,
      bus,
      ...(stopping.signal ? { signal: stopping.signal } : {}),
    }),
    probe,
  };
}

export function updatesParts(deps: UpdatesDeps, replace: Partial<UpdatesParts> = {}): UpdatesParts {
  const { driver, record, updateLog, presence, bus, keepaliveMs, streamTimers } = deps;
  const writeStep = replaced(replace, "writeStep", () => (record ? stepWriter(record) : () => {}));
  const stopping = replaced(replace, "stopping", abortable);

  return {
    writeStep,
    stopping,
    update: replaced(replace, "update", () => hubUpdater(deps)),
    clientVersions: replaced(replace, "clientVersions", () => driver.clientVersions()),
    latest: replaced(replace, "latest", () => createLatestRelease(releaseIo("latest"))),
    releaseList: replaced(replace, "releaseList", () => createReleaseList(releaseIo("releases"))),
    tracking: replaced(replace, "tracking", () => trackingFor(deps, { stopping })),
    events: replaced(replace, "events", () =>
      record
        ? new HubEventsService({ record, updateLog, presence, bus, keepaliveMs, timers: streamTimers })
        : undefined,
    ),
  };
}
