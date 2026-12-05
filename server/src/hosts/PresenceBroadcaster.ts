import type { Presence } from "../shared/presence";

/** Whatever holds the presence of the nodes. The node watchers do. */
export interface PresenceSource {
  presence(): Presence[];
}

/**
 * Passes each change of the presence of a host to the log and then to every subscriber. It also lists the presence that
 * the node watchers hold. The watchers need this object to publish, so they are attached after they exist.
 */
export class PresenceBroadcaster {
  private readonly subscribers = new Set<(presence: Presence) => void>();
  private source: PresenceSource | undefined;

  constructor(private readonly log: (presence: Presence) => void) {}

  /** Sets where `list` reads. Call it once, when the node watchers exist. */
  attach(source: PresenceSource): void {
    this.source = source;
  }

  readonly list = (): Presence[] => {
    if (!this.source) throw new Error("the presence source is not attached yet");
    return this.source.presence();
  };

  readonly onChange = (subscriber: (presence: Presence) => void): (() => void) => {
    this.subscribers.add(subscriber);
    return () => void this.subscribers.delete(subscriber);
  };

  /** Logs the change, then tells the subscribers. A subscriber that throws does not stop the others. */
  publish(presence: Presence): void {
    this.log(presence);

    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(presence);
      } catch {
        // a broken subscriber must not stop the others
      }
    }
  }
}
