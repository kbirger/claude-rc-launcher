import { Observable } from "rxjs";
import type { SseMessage } from "./SseEdge";

/**
 * The messages of one stream: the snapshot, then the changes, with no gap. The snapshot comes first. A change that comes
 * while `snapshot()` runs can also be in the snapshot. At subscribe time it subscribes to `changes` first and holds what
 * arrives. Then it reads `snapshot()`, sends those messages, sends the held changes and then passes the changes through.
 * A throw in `snapshot()` is an error of the stream. The end of the subscription ends the subscription to `changes`.
 */
export function snapshotThenChanges<Message extends SseMessage = SseMessage>(
  snapshot: () => Message[],
  changes: Observable<Message>,
): Observable<Message> {
  return new Observable<Message>((subscriber) => {
    const held: Message[] = [];
    // An object, so that TypeScript does not narrow the flags: the callbacks below change them.
    const state = { live: false, ended: false };

    // Added to the subscriber before snapshot() runs, so that a throw there still ends this subscription.
    subscriber.add(
      changes.subscribe({
        next: (change) => {
          if (state.live) subscriber.next(change);
          else held.push(change);
        },
        error: (error: unknown) => {
          subscriber.error(error);
        },
        // An end before the snapshot (a closed bus) waits, so that the snapshot and the held changes still go out.
        complete: () => {
          if (state.live) subscriber.complete();
          else state.ended = true;
        },
      }),
    );

    for (const message of snapshot()) subscriber.next(message);
    // A change that arrives while the held ones go out is pushed to the end of the list, so the order stays.
    for (let change = held.shift(); change !== undefined; change = held.shift()) subscriber.next(change);
    state.live = true;
    if (state.ended) subscriber.complete();
  });
}
