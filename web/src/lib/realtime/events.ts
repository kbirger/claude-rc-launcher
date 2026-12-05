import type { QueryCacheNotifyEvent, QueryClient } from "@tanstack/svelte-query";
import type { HostInfo } from "../features/hosts";
import { HOSTS_KEY } from "../features/hosts";
import type { LogLine, UpdateEntry } from "../features/updates";
import { HISTORY_KEY, LATEST_KEY, LOGS_KEY, UPDATES_KEY } from "../features/updates";
import { keepStream, type Visibility } from "./stream";

export type Presence = {
  host: string;
  status: "online" | "offline" | "restarting" | "error";
  version?: string;
  reason?: string;
  at: string;
};

const MAX_LINES = 200;
const HOST_STATUS = { online: "ok", offline: "offline", restarting: "restarting", error: "error" } as const;

type Timer = ReturnType<typeof setTimeout>;
type Log = { info(...args: unknown[]): void; warn(...args: unknown[]): void };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The host with the status, the version and the error that a presence event reports. */
function hostAfterPresence(host: HostInfo, item: Presence): HostInfo {
  const status = Object.hasOwn(HOST_STATUS, item.status) ? HOST_STATUS[item.status] : "error";
  const { error: _drop, ...rest } = host;
  return {
    ...rest,
    status,
    ...(item.version !== undefined ? { version: item.version } : {}),
    ...(item.status !== "online" && item.reason ? { error: item.reason } : {}),
  };
}

// An event that does not parse is skipped. The next event brings the state.
const skipIfBroken = (handler: (data: string) => void) => (data: string) => {
  try {
    handler(data);
  } catch {
    // Skipped.
  }
};

/** Writes the events of the stream into the query cache. */
class EventCacheWriter {
  readonly #client: QueryClient;
  readonly #log: Log;

  constructor(client: QueryClient, log: Log) {
    this.#client = client;
    this.#log = log;
  }

  /** The handlers of the named events of the stream. */
  listeners(): Record<string, (data: string) => void> {
    return {
      snapshot: skipIfBroken((data) => this.#onSnapshot(data)),
      update: skipIfBroken((data) => this.#onUpdate(data)),
      log: skipIfBroken((data) => this.#onLog(data)),
      presence: skipIfBroken((data) => this.#onPresence(data)),
    };
  }

  /** After a reconnect the page may have missed events: read the state again. The first open needs no read, the snapshot carries it. */
  onOpen(opens: number) {
    if (opens <= 1) return;
    for (const queryKey of [UPDATES_KEY, HOSTS_KEY, HISTORY_KEY, LATEST_KEY])
      void this.#client.invalidateQueries({ queryKey });
  }

  #invalidateHosts() {
    void this.#client.invalidateQueries({ queryKey: HOSTS_KEY });
  }

  // Patches status, version and error of the cached host. Returns true when the host list is stale: the version changed,
  // or the host is not in a loaded list (a new node). A cold cache is left alone.
  #patchHost(item: Presence): boolean {
    let stale = false;
    this.#client.setQueryData<HostInfo[]>(HOSTS_KEY, (cur) => {
      if (!cur) return cur;
      const known = cur.find((host) => host.id === item.host);

      if (!known) {
        stale = true;
        return cur;
      }

      stale = item.version !== undefined && item.version !== known.version;
      return cur.map((host) => (host.id === item.host ? hostAfterPresence(host, item) : host));
    });
    return stale;
  }

  #onSnapshot(data: string) {
    const snap = JSON.parse(data);
    if (!snap || !Array.isArray(snap.updates) || !Array.isArray(snap.presence)) return;
    this.#log.info(`[claude-rc] snapshot: ${snap.updates.length} updates, ${snap.presence.length} hosts`);
    this.#client.setQueryData<UpdateEntry[]>(UPDATES_KEY, snap.updates);
    if (isPlainObject(snap.logs)) this.#client.setQueryData<Record<string, LogLine[]>>(LOGS_KEY, snap.logs);
    if ((snap.presence as Presence[]).map((item) => this.#patchHost(item)).some(Boolean)) this.#invalidateHosts();
  }

  #onUpdate(data: string) {
    const entry = JSON.parse(data) as UpdateEntry;
    this.#client.setQueryData<UpdateEntry[]>(UPDATES_KEY, (cur = []) => {
      const index = cur.findIndex((existing) => existing.host === entry.host);
      return index < 0 ? [...cur, entry] : cur.map((existing, position) => (position === index ? entry : existing));
    });
  }

  #onLog(data: string) {
    const line = JSON.parse(data) as { host: string; line: string; at: string };
    this.#client.setQueryData<Record<string, LogLine[]>>(LOGS_KEY, (cur = {}) => ({
      ...cur,
      [line.host]: [...(cur[line.host] ?? []), { line: line.line, at: line.at }].slice(-MAX_LINES),
    }));
  }

  #onPresence(data: string) {
    if (this.#patchHost(JSON.parse(data) as Presence)) this.#invalidateHosts();
  }
}

// The update list of a successful read of the updates query, or nothing for any other cache event.
function updatesOf(event: QueryCacheNotifyEvent): UpdateEntry[] | undefined {
  if (event.type !== "updated" || event.action.type !== "success") return undefined;
  if (event.query.queryKey.length !== 1 || event.query.queryKey[0] !== UPDATES_KEY[0]) return undefined;
  const data = event.query.state.data as UpdateEntry[] | undefined;
  return Array.isArray(data) ? data : undefined;
}

/**
 * Whatever way the update list changes (a snapshot, an update event or the 3 second poll), a new update or a new status
 * changes the host list (the version, `stale`) and a finished update adds an item to the history. A new step or a new
 * output line changes neither. The first list only sets the starting point.
 */
class UpdateChangeWatcher {
  readonly #client: QueryClient;
  #seen: Map<string, string> | undefined;

  constructor(client: QueryClient) {
    this.#client = client;
  }

  /** Starts to watch the cache. Returns the stop function. */
  start(): () => void {
    return this.#client.getQueryCache().subscribe((event) => this.#onCacheEvent(event));
  }

  #onCacheEvent(event: QueryCacheNotifyEvent) {
    const data = updatesOf(event);
    if (!data) return;
    const next = new Map(data.map((item) => [item.host, `${item.startedAt}|${item.status}`]));
    if (this.#seen) this.#invalidateChanged(data, this.#seen, next);
    this.#seen = next;
  }

  #invalidateChanged(data: UpdateEntry[], seen: Map<string, string>, next: Map<string, string>) {
    const changed = data.filter((item) => seen.get(item.host) !== next.get(item.host));
    if (changed.length > 0) void this.#client.invalidateQueries({ queryKey: HOSTS_KEY });
    if (changed.some((item) => item.status !== "running"))
      void this.#client.invalidateQueries({ queryKey: HISTORY_KEY });
  }
}

type EventsOptions = {
  client: QueryClient;
  open?: (url: string) => EventSource;
  delays?: number[];
  setTimeout?: (f: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
  visibility?: Visibility;
  hiddenMs?: number;
  /** Where the `[claude-rc]` lines go. Never gets output lines or error text of a node. */
  log?: Log;
};

/**
 * Keeps the shared event stream open (see `keepStream` for the retries and the hidden tab) and writes its events into
 * the query cache. After a reconnect it invalidates the keys that it owns.
 */
export function connectEvents(options: EventsOptions): () => void {
  const log = options.log ?? console;
  const writer = new EventCacheWriter(options.client, log);
  const offCache = new UpdateChangeWatcher(options.client).start();
  const stopStream = keepStream({
    url: "/api/events",
    name: "event stream",
    open: options.open,
    delays: options.delays,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    visibility: options.visibility,
    hiddenMs: options.hiddenMs,
    log,
    onOpen: (opens) => writer.onOpen(opens),
    listeners: writer.listeners(),
  });

  return () => {
    offCache();
    stopStream();
  };
}
