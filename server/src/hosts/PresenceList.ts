import type { Presence } from "../shared/presence";

/** Whatever holds the presence of the nodes. The node watchers do. */
export interface PresenceSource {
  presence(): Presence[];
}

/**
 * The presence of every host, as the node watchers hold it. The parts that read the list exist before the watchers, so
 * the watchers are attached later. The changes go on the hub bus as `host.presence`.
 */
export class PresenceList {
  private source: PresenceSource | undefined;

  /** Sets where `list` reads. Call it once, when the node watchers exist. */
  attach(source: PresenceSource): void {
    this.source = source;
  }

  /** Before the watchers are attached, no node is known to be online, so the list is empty. */
  readonly list = (): Presence[] => this.source?.presence() ?? [];
}
