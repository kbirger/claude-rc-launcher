// When an index scans: slowly while nobody watches, often while a hub sends heartbeats. See "Node polling in the target"
// in docs/superpowers/specs/2026-12-06-rx-message-bus-design.md.
import { concat, distinctUntilChanged, interval, map, merge, of, startWith, switchMap, timer } from "rxjs";
import type { Observable, SchedulerLike } from "rxjs";

/** A scan request: `all` scans every instance, `live` reads the live-session files again, `instance` rescans one. */
export type Trigger = { scope: "all" } | { scope: "live" } | { scope: "instance"; id: string };

export const ALL: Trigger = { scope: "all" };
export const LIVE: Trigger = { scope: "live" };

/** The poll times of an index, in milliseconds. */
export interface PollIntervals {
  /** A full scan while nobody watches. */
  passiveAllMs: number;
  /** A live refresh while a hub watches. */
  activeLiveMs: number;
  /** A full scan while a hub watches. */
  activeAllMs: number;
}

export const SESSION_POLL: PollIntervals = { passiveAllMs: 300_000, activeLiveMs: 3000, activeAllMs: 10_000 };

/** An instance index ignores `live`: both active times are the same. */
export const INSTANCE_POLL: PollIntervals = { passiveAllMs: 300_000, activeLiveMs: 5000, activeAllMs: 5000 };

/** A node stays watched this long after the last heartbeat. */
export const WATCH_WINDOW_MS = 60_000;

/** True from the first heartbeat until `windowMs` after the last one. */
export function watched(beats: Observable<unknown>, windowMs: number, scheduler: SchedulerLike): Observable<boolean> {
  return beats.pipe(
    switchMap(() => concat(of(true), timer(windowMs, scheduler).pipe(map(() => false)))),
    startWith(false),
    distinctUntilChanged(),
  );
}

/** The scan requests of an index: slow while nobody watches, fast while a hub does. */
export function pollTriggers(
  active: Observable<boolean>,
  intervals: PollIntervals,
  scheduler: SchedulerLike,
): Observable<Trigger> {
  return active.pipe(
    switchMap((isActive) =>
      isActive
        ? merge(
            of(ALL),
            interval(intervals.activeLiveMs, scheduler).pipe(map(() => LIVE)),
            interval(intervals.activeAllMs, scheduler).pipe(map(() => ALL)),
          )
        : interval(intervals.passiveAllMs, scheduler).pipe(map(() => ALL)),
    ),
  );
}
