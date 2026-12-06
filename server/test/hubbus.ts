// A hub bus for tests that also counts the open subscriptions of each topic, so that a test can check a stop.
import type { HubTopics } from "../src/hosts/hubTopics";
import { MessageBus } from "../src/shared/MessageBus";
import type { TopicName } from "../src/shared/MessageBus";

export class TestHubBus extends MessageBus<HubTopics> {
  private readonly counts = new Map<string, number>();

  override subscribe<Name extends TopicName<HubTopics>>(
    name: Name,
    listener: (value: HubTopics[Name]) => void,
  ): () => void {
    this.change(name, 1);
    const off = super.subscribe(name, listener);
    let ended = false;

    return () => {
      if (ended) return;
      ended = true;
      this.change(name, -1);
      off();
    };
  }

  /** The subscriptions of `name` through `subscribe` that have not ended. */
  open(name: TopicName<HubTopics>): number {
    return this.counts.get(name) ?? 0;
  }

  private change(name: string, by: number): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }
}

export function testHubBus(): TestHubBus {
  return new TestHubBus();
}
