import { Observable, ignoreElements, share } from "rxjs";
import type { MonoTypeOperatorFunction } from "rxjs";

/**
 * Runs `beats` while at least one stream that uses the operator is open. One call makes one shared subscription to
 * `beats`: the first stream starts it at once, before it subscribes to its source, and the last stream to end stops it.
 * The values of `beats` do not reach the streams. An error of `beats` is an error of each open stream. An error at
 * subscribe time ends the stream before it subscribes to its source. The end of `beats` does not end a stream, and the
 * end of the source ends its stream.
 */
export function whileWatched<T>(beats: Observable<unknown>): MonoTypeOperatorFunction<T> {
  const shared = beats.pipe(ignoreElements(), share());

  return (source) =>
    new Observable<T>((subscriber) => {
      subscriber.add(
        shared.subscribe({
          error: (error: unknown) => {
            subscriber.error(error);
          },
        }),
      );
      // An error of the beats at subscribe time has closed the stream. The source is then not needed.
      if (subscriber.closed) return;
      subscriber.add(source.subscribe(subscriber));
    });
}
