import { nodeWatcherFleet } from "../../src/dependency-injection/hosts";
import type { FleetDeps } from "../../src/dependency-injection/hosts";
import type { Presence } from "../../src/shared/presence";

/**
 * One loop for each host of the registry (except `local`). Each loop keeps an event stream open to its node,
 * publishes the presence of the node, copies the output lines into `log` and reports the steps. A stream that
 * is silent for 45 seconds is aborted. Bytes count as activity even when they are keepalive comments.
 */
export function createNodeWatchers(options: FleetDeps): {
  presence(): Presence[];
  endRestarting(host: string): void;
  stop(): void;
} {
  const fleet = nodeWatcherFleet(options);
  fleet.start();

  return {
    presence: () => fleet.presence(),
    endRestarting: (host) => {
      fleet.endRestarting(host);
    },
    stop: () => {
      fleet.stop();
    },
  };
}
