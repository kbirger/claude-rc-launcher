/*
 * The message bus of one process. Every in-process event goes through it: a producer publishes on a topic, and each
 * subscriber of that topic gets the value. One subject carries all the messages, so that all the subscribers of a bus
 * share one order, also across topics and `all()`. A subscriber that throws does not stop the others: RxJS reports the
 * error to `config.onUnhandledError` (see `rxErrors.ts`).
 */
import { Subject, filter, map } from "rxjs";
import type { Observable } from "rxjs";

export type TopicName<Topics> = keyof Topics & string;

/** One message of a bus: the topic name and its value. */
export type TopicMessage<Topics> = {
  [Name in TopicName<Topics>]: { name: Name; value: Topics[Name] };
}[TopicName<Topics>];

export class MessageBus<Topics extends object> {
  private readonly messages = new Subject<TopicMessage<Topics>>();
  private closed = false;

  publish<Name extends TopicName<Topics>>(name: Name, value: Topics[Name]): void {
    if (this.closed) return;
    this.messages.next({ name, value });
  }

  /** The values of one topic. */
  on<Name extends TopicName<Topics>>(name: Name): Observable<Topics[Name]> {
    return this.messages.pipe(
      filter((message) => message.name === name),
      map((message) => message.value as Topics[Name]),
    );
  }

  /** Calls `listener` with each value of one topic. The result ends the subscription. */
  subscribe<Name extends TopicName<Topics>>(name: Name, listener: (value: Topics[Name]) => void): () => void {
    const subscription = this.on(name).subscribe(listener);

    return () => {
      subscription.unsubscribe();
    };
  }

  /** Every message, with its topic name, in publish order. */
  all(): Observable<TopicMessage<Topics>> {
    return this.messages.asObservable();
  }

  /** Completes every subscription. A later publish does nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.messages.complete();
  }
}
