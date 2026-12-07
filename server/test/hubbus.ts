// A hub bus for tests that also counts the open subscriptions of each topic, so that a test can check a stop.
import { defer, finalize } from "rxjs";
import type { Observable } from "rxjs";
import type { HubTopics } from "../src/hosts/hubTopics";
import { MessageBus } from "../src/shared/MessageBus";
import type { TopicName } from "../src/shared/MessageBus";

export class TestHubBus extends MessageBus<HubTopics> {
  private readonly counts = new Map<string, number>();

  /** Counts each subscription from its start to its end. `subscribe` goes through `on`, so it counts once too. */
  override on<Name extends TopicName<HubTopics>>(name: Name): Observable<HubTopics[Name]> {
    return defer(() => {
      this.change(name, 1);
      return super.on(name);
    }).pipe(
      finalize(() => {
        this.change(name, -1);
      }),
    );
  }

  /** The subscriptions of `name` through `on` or `subscribe` that have not ended. */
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
