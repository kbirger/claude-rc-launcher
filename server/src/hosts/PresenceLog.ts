import type { Presence } from "../shared/presence";
import type { HubBus } from "./hubTopics";

/** Writes each change of the presence of a host to the log. */
export class PresenceLog {
  constructor(private readonly log: (presence: Presence) => void) {}

  /** Logs each `host.presence` of the hub bus. The result ends the subscription. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    return bus.subscribe("host.presence", (presence) => {
      this.log(presence);
    });
  }
}
