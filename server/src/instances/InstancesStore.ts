/*
 * The hub copy of the instance lists. Each node sends its list on the node stream; the hub's own index gives the list of
 * `local`. The store keeps the latest list of each host and combines it with presence, as SessionsStore does.
 */
import type { HubBus } from "../hosts";
import type { Presence } from "../shared/presence";
import type { InstancesPayload } from "./InstanceIndex";
import type { Instance } from "./types";

export interface InstanceHostStatus {
  id: string;
  name: string;
  /** `unsupported` is a node that is older than this hub: the web reads its list over HTTP. */
  status: "ok" | "offline" | "error" | "loading" | "unsupported";
  error?: string;
  scannedAt?: string;
}
export interface InstanceHostPart {
  host: InstanceHostStatus;
  instances: Instance[];
}
export type InstanceStoreChange = { type: "host"; part: InstanceHostPart } | { type: "reset" };

/** The part of the host registry that the store reads. This feature names only what it uses. */
interface Registry {
  list(): { host: { id: string; name: string } }[];
  get(id: string): { host: { name: string } } | undefined;
}
interface PresenceSource {
  list(): Presence[];
}

const LOCAL = "local";

/** The watcher checks the shape of a list, not of its items. */
const isInstance = (value: unknown): value is Instance =>
  typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string";

/** The part of a node that is not online, or `undefined`. The hub itself is never down. */
function downPart(host: { id: string; name: string }, presence: Presence[]): InstanceHostPart | undefined {
  const item = host.id === LOCAL ? undefined : presence.find((entry) => entry.host === host.id);
  if (!item || item.status === "online") return undefined;
  return {
    host: { ...host, status: item.status === "error" ? "error" : "offline", error: item.reason ?? item.status },
    instances: [],
  };
}

export class InstancesStore {
  private readonly lists = new Map<string, InstancesPayload | "unsupported">();
  private readonly subs = new Set<(change: InstanceStoreChange) => void>();
  private readonly offs: (() => void)[] = [];

  /** `bus` gives the changes of the registry and of the presence. */
  constructor(
    private readonly o: {
      localName: string;
      registry: Registry;
      presence: PresenceSource;
      bus: Pick<HubBus, "subscribe">;
    },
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

  /** Keeps the newest list of `host`. No payload means that the node is too old to send one. */
  set(host: string, payload: InstancesPayload | undefined): void {
    if (host !== LOCAL && !this.o.registry.get(host)) return;
    this.lists.set(
      host,
      payload ? { scannedAt: payload.scannedAt, instances: payload.instances.filter(isInstance) } : "unsupported",
    );
    this.emitHost(host);
  }

  /** The local node first, then the hosts in registry order. */
  answer(): { hosts: InstanceHostPart[] } {
    const presence = this.o.presence.list();
    return {
      hosts: [
        this.partOf({ id: LOCAL, name: this.o.localName }, presence),
        ...this.o.registry.list().map(({ host }) => this.partOf({ id: host.id, name: host.name }, presence)),
      ],
    };
  }

  subscribe(fn: (change: InstanceStoreChange) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  stop(): void {
    for (const off of this.offs.splice(0)) off();
    this.subs.clear();
  }

  private emitHost(id: string, item?: Presence): void {
    if (this.subs.size === 0) return;
    const name = id === LOCAL ? this.o.localName : this.o.registry.get(id)?.host.name;
    if (name === undefined) return;
    this.emit({ type: "host", part: this.partOf({ id, name }, item ? [item] : this.o.presence.list()) });
  }

  private emit(change: InstanceStoreChange): void {
    for (const fn of [...this.subs]) {
      try {
        fn(change);
      } catch {
        // one bad listener must not stop the others
      }
    }
  }

  private partOf(host: { id: string; name: string }, presence: Presence[]): InstanceHostPart {
    const down = downPart(host, presence);
    if (down) return down;
    const list = this.lists.get(host.id);
    if (!list) return { host: { ...host, status: "loading" }, instances: [] };
    if (list === "unsupported") return { host: { ...host, status: "unsupported" }, instances: [] };
    return { host: { ...host, status: "ok", scannedAt: list.scannedAt }, instances: list.instances };
  }
}
