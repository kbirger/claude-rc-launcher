import type { Presence } from "../shared/presence";
import { NodeWatcherFleet } from "./NodeWatcherFleet";
import type { NodeWatcherFleetOptions } from "./NodeWatcherFleet";

/**
 * One loop for each host of the registry (except `local`). Each loop keeps an event stream open to its node,
 * publishes the presence of the node, copies the output lines into `log` and reports the steps. A stream that
 * is silent for 45 seconds is aborted. Bytes count as activity even when they are keepalive comments.
 */
export function createNodeWatchers(options: NodeWatcherFleetOptions): {
  presence(): Presence[];
  endRestarting(host: string): void;
  stop(): void;
} {
  const fleet = new NodeWatcherFleet(options);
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
