/*
 * The base of the hub stores that keep one list for each host (SessionsStore, InstancesStore). Each node sends its list
 * on the node stream, and the hub's own index gives the list of `local`. The store keeps the latest list of each host
 * and combines it with presence: a host that is not online has an empty part, whatever its last list said.
 */
import type { Presence } from "../shared/presence";
import type { HubBus } from "./hubTopics";

/** A change of a store: one host has a new part, or the list of hosts changed. */
export type HostStoreChange<Part> = { type: "host"; part: Part } | { type: "reset" };

/** The name of a host as the store shows it. */
export interface HostName {
  id: string;
  name: string;
}

/** A host that has no list to show: not online, or no list yet. */
export interface EmptyHost extends HostName {
  status: "offline" | "error" | "loading";
  error?: string;
}

export interface HostListStoreOptions {
  /** The name of the host `local`. Undefined on a hub that runs no sessions: the store then has no part for `local`. */
  localName: string | undefined;
  /** The part of the host registry that the store reads. */
  registry: {
    list(): { host: HostName }[];
    get(id: string): { host: { name: string } } | undefined;
  };
  presence: { list(): Presence[] };
  /** Gives the changes of the registry and of the presence. */
  bus: Pick<HubBus, "subscribe">;
}

export const LOCAL = "local";

/**
 * The host that is not online, or undefined. `local` has no presence. A host without an entry counts as online: the
 * first second after a hub start, or a host just added.
 */
function downHost(host: HostName, presence: Presence[]): EmptyHost | undefined {
  const item = host.id === LOCAL ? undefined : presence.find((entry) => entry.host === host.id);
  if (!item || item.status === "online") return undefined;
  return { ...host, status: item.status === "error" ? "error" : "offline", error: item.reason ?? item.status };
}

export abstract class HostListStore<List, Part> {
  private readonly lists = new Map<string, List>();
  private stopped = false;
  private readonly offs: (() => void)[] = [];

  /** Reads no presence here: the hub builds the store before the watcher that fills presence exists. */
  constructor(
    protected readonly o: HostListStoreOptions,
    private readonly publish: (change: HostStoreChange<Part>) => void,
  ) {
    this.offs.push(
      // Added, removed or renamed: a new snapshot carries the new list of hosts and their names.
      o.bus.subscribe("hosts.changed", (change) => {
        if (change.type === "removed") this.lists.delete(change.id);
        this.emit({ type: "reset" });
      }),
      o.bus.subscribe("host.presence", (item) => {
        if (item.host === LOCAL || !o.registry.get(item.host)) return;
        this.emitHost(item.host, item);
      }),
    );
  }

  stop(): void {
    for (const off of this.offs.splice(0)) off();
    this.stopped = true;
  }

  /** The part of a host that has no list to show. */
  protected abstract emptyPart(host: EmptyHost): Part;
  /** The part of an online host with its last list. */
  protected abstract listPart(host: HostName, list: List): Part;

  /** Keeps the newest list of `host`. A list of a host that is not local and not in the registry is dropped. */
  protected keep(host: string, list: List): void {
    if (this.nameOf(host) === undefined) return;
    this.lists.set(host, list);
    this.emitHost(host);
  }

  protected listOf(host: string): List | undefined {
    return this.lists.get(host);
  }

  /** The part of each host: the local node first, when the hub has one, then the hosts in registry order. */
  protected parts(): Part[] {
    const presence = this.o.presence.list();
    const { localName } = this.o;
    return [
      ...(localName === undefined ? [] : [this.partOf({ id: LOCAL, name: localName }, presence)]),
      ...this.o.registry.list().map(({ host }) => this.partOf({ id: host.id, name: host.name }, presence)),
    ];
  }

  /** The name of a host that the store shows, or undefined. */
  private nameOf(id: string): string | undefined {
    return id === LOCAL ? this.o.localName : this.o.registry.get(id)?.host.name;
  }

  /** `item` is the presence that caused the change, so the part does not depend on when the watcher updates its list. */
  private emitHost(id: string, item?: Presence): void {
    const name = this.nameOf(id);
    if (name === undefined) return;
    this.emit({ type: "host", part: this.partOf({ id, name }, item ? [item] : this.o.presence.list()) });
  }

  private emit(change: HostStoreChange<Part>): void {
    if (!this.stopped) this.publish(change);
  }

  private partOf(host: HostName, presence: Presence[]): Part {
    const down = downHost(host, presence);
    if (down) return this.emptyPart(down);
    const list = this.lists.get(host.id);
    return list === undefined ? this.emptyPart({ ...host, status: "loading" }) : this.listPart(host, list);
  }
}
