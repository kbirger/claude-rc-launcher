/*
 * The hub copy of the instance lists. Each node sends its list on the node stream; the hub's own index gives the list of
 * `local`. The store keeps the latest list of each host and combines it with presence (see HostListStore).
 */
import { HostListStore } from "../hosts";
import type { EmptyHost, HostListStoreOptions, HostName, HostStoreChange, HubBus } from "../hosts";
import type { InstancesPayload } from "./InstanceIndex";
import type { Instance, InstanceHostPart, InstancesSnapshot } from "#contracts/instances";

export type InstanceStoreChange = HostStoreChange<InstanceHostPart>;

/** The watcher checks the shape of a list, not of its items. */
const isInstance = (value: unknown): value is Instance =>
  typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string";

export class InstancesStore extends HostListStore<InstancesPayload | "unsupported", InstanceHostPart> {
  /** `bus` gives the changes of the registry and of the presence. */
  constructor(options: Omit<HostListStoreOptions, "bus"> & { bus: Pick<HubBus, "subscribe" | "publish"> }) {
    super(options, (change) => {
      options.bus.publish("instances.change", change);
    });
  }

  /** Keeps the newest list of `host`. No payload means that the node is too old to send one. */
  set(host: string, payload: InstancesPayload | undefined): void {
    this.keep(
      host,
      payload ? { scannedAt: payload.scannedAt, instances: payload.instances.filter(isInstance) } : "unsupported",
    );
  }

  /** The local node first, then the hosts in registry order. */
  answer(): InstancesSnapshot {
    return { hosts: this.parts() };
  }

  protected override emptyPart(host: EmptyHost): InstanceHostPart {
    return { host, instances: [] };
  }

  protected override listPart(host: HostName, list: InstancesPayload | "unsupported"): InstanceHostPart {
    if (list === "unsupported") return { host: { ...host, status: "unsupported" }, instances: [] };
    return { host: { ...host, status: "ok", scannedAt: list.scannedAt }, instances: list.instances };
  }
}
