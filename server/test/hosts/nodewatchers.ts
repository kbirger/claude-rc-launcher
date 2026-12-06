import { nodeWatcherFleet } from "../../src/dependency-injection/hosts";
import type { FleetDeps } from "../../src/dependency-injection/hosts";
import type { HostChange } from "../../src/hosts/HostRegistry";
import type { HubTopics } from "../../src/hosts/hubTopics";
import type { NodeTopics } from "../../src/hosts/nodeTopics";
import type { InstancesPayload } from "../../src/instances";
import type { ProcessesPayload, SessionsPayload } from "../../src/sessions";
import { MessageBus } from "../../src/shared/MessageBus";
import type { Presence } from "../../src/shared/presence";

/** What the tests read from the hub bus, as one callback for each kind of report. */
export interface FleetCallbacks {
  onPresence(presence: Presence): void;
  onStep(host: string, event: NodeTopics["step"]): void;
  onSessions?(host: string, payload: SessionsPayload): void;
  onProcesses?(host: string, payload: ProcessesPayload): void;
  onInstances?(host: string, payload: InstancesPayload | undefined): void;
  /** Every `node.ssh.` message, with the node event name (`ssh.request`) and its value. */
  onSsh?(host: string, event: string, data: unknown): void;
  /** Every `node.sudo.` message, with the node event name (`sudo.request`) and its value. */
  onSudo?(host: string, event: string, data: unknown): void;
  onOnline?(host: string): void;
  onOffline?(host: string): void;
  onRemoved?(host: string): void;
}

/** Calls the callbacks with the messages of the hub bus. */
function forward(bus: MessageBus<HubTopics>, callbacks: FleetCallbacks): void {
  bus.subscribe("host.presence", (presence) => {
    callbacks.onPresence(presence);
  });
  bus.subscribe("node.step", ({ host, value }) => {
    callbacks.onStep(host, value);
  });
  bus.subscribe("node.sessions", ({ host, value }) => callbacks.onSessions?.(host, value));
  bus.subscribe("node.processes", ({ host, value }) => callbacks.onProcesses?.(host, value));
  bus.subscribe("node.instances", ({ host, value }) => callbacks.onInstances?.(host, value));
  bus.subscribe("host.online", ({ host }) => callbacks.onOnline?.(host));
  bus.subscribe("host.offline", ({ host }) => callbacks.onOffline?.(host));
  bus.subscribe("host.removed", ({ host }) => callbacks.onRemoved?.(host));
  bus.all().subscribe(({ name, value }) => {
    const event = name.slice("node.".length);
    const { host } = value as { host: string };
    const data = (value as { value?: unknown }).value;
    if (name.startsWith("node.ssh.")) callbacks.onSsh?.(host, event, data);
    if (name.startsWith("node.sudo.")) callbacks.onSudo?.(host, event, data);
  });
}

/**
 * One loop for each host of the registry (except `local`). Each loop keeps an event stream open to its node,
 * publishes the presence of the node, copies the output lines into `log` and reports the steps. A stream that
 * is silent for 45 seconds is aborted. Bytes count as activity even when they are keepalive comments.
 */
/** A test registry that tells its own changes. The harness puts them on the hub bus as `hosts.changed`. */
interface ChangingRegistry {
  onChange?(listener: (change: HostChange) => void): () => void;
}

export function createNodeWatchers(
  options: Omit<FleetDeps, "bus" | "registry"> & {
    registry: FleetDeps["registry"] & ChangingRegistry;
  } & FleetCallbacks,
): {
  presence(): Presence[];
  endRestarting(host: string): void;
  stop(): void;
} {
  const bus = new MessageBus<HubTopics>();
  forward(bus, options);
  const offRegistry = options.registry.onChange?.((change) => {
    bus.publish("hosts.changed", change);
  });
  const fleet = nodeWatcherFleet({ ...options, bus });
  fleet.start();

  return {
    presence: () => fleet.presence(),
    endRestarting: (host) => {
      fleet.endRestarting(host);
    },
    stop: () => {
      fleet.stop();
      offRegistry?.();
      bus.close();
    },
  };
}
