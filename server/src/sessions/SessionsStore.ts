/*
 * The hub copy of the session lists. Each node sends its list on the node stream, and the hub's own index gives the
 * list of `local`. The hub bus carries both as `node.sessions` (see `listen`). The store keeps the latest list of each
 * host and combines it with presence (see HostListStore): it is the one place that says what status a host has in
 * `GET /api/sessions`. The hub sorts nothing.
 */
import { HostListStore } from "../hosts";
import type { EmptyHost, HostListStoreOptions, HostName, HostStoreChange, HubBus } from "../hosts";
import type { HostList } from "./hostlist";
import type { SessionsPayload } from "./SessionIndex";
import type { AllSessions, HostPart, SessionRow } from "#contracts/sessions";

export type { HostPart };
export type StoreChange = HostStoreChange<HostPart>;

/** The watcher checks the shape of a list, not of its items. A row the hub cannot show is dropped here. */
const isRow = (value: unknown): value is SessionRow => {
  if (typeof value !== "object" || value === null) return false;
  const { id, instance } = value as { id?: unknown; instance?: unknown };
  return typeof id === "string" && typeof instance === "object" && instance !== null;
};

export class SessionsStore extends HostListStore<SessionsPayload, HostPart> {
  constructor(
    options: Omit<HostListStoreOptions, "registry" | "bus"> & {
      registry: Pick<HostList, "list" | "get">;
      /** Gives the changes of the registry and of the presence. */
      bus: Pick<HubBus, "subscribe" | "publish">;
    },
  ) {
    super(options, (change) => {
      options.bus.publish("sessions.change", change);
    });
  }

  /** Keeps the newest list of `host`. A list of a host that is not local and not in the registry is dropped. */
  set(host: string, payload: SessionsPayload): void {
    const sessions = Array.isArray(payload.sessions) ? payload.sessions.filter(isRow) : [];
    this.keep(host, {
      scannedAt: payload.scannedAt,
      available: payload.available,
      sessions,
      ...(payload.truncated === true ? { truncated: true } : {}),
    });
  }

  /** Takes the list of each host from `node.sessions`. The result ends the subscription. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    return bus.subscribe("node.sessions", ({ host, value }) => {
      this.set(host, value);
    });
  }

  /** The local node first, then the hosts in registry order. */
  answer(): AllSessions {
    const parts = this.parts();
    return { sessions: parts.flatMap((part) => part.rows), hosts: parts.map((part) => part.host) };
  }

  /** False only when the last list of `host` says the node has no session files. */
  available(host: string): boolean {
    return this.listOf(host)?.available !== false;
  }

  protected override emptyPart(host: EmptyHost): HostPart {
    return { host, rows: [] };
  }

  protected override listPart(host: HostName, list: SessionsPayload): HostPart {
    if (!list.available) return { host: { ...host, status: "unavailable" }, rows: [] };
    return {
      host: { ...host, status: "ok", scannedAt: list.scannedAt, ...(list.truncated ? { truncated: true } : {}) },
      rows: list.sessions.map((summary) => ({ ...summary, host })),
    };
  }
}
