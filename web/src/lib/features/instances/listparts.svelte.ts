// Parts of the instance list model. Each must run inside a component or an $effect.root, as the model does.
import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { createQuery, skipToken, type QueryClient } from "@tanstack/svelte-query";
import { INSTANCE_STATUS_KEY, type InstanceHostStatus } from "../../realtime/instances";

const CLOCK_MS = 30_000;
const STOP_ERROR_MS = 10_000;

/**
 * The time for the uptimes. The list changes only when the node has something new, so the page has its own clock.
 * `listTime` is the time of the last list change: a change gives a fresh time too.
 */
export function createPageClock(listTime: () => number) {
  let tick = $state(0);
  $effect(() => {
    const timer = setInterval(() => tick++, CLOCK_MS);
    return () => clearInterval(timer);
  });
  const now = $derived.by(() => {
    void tick;
    void listTime();
    return Date.now();
  });
  return {
    get now() {
      return now;
    },
  };
}

/** The error of a host that the instances stream cannot reach, or "". The status has no read of its own. */
export function createHostStreamError(host: string, client: QueryClient) {
  const statusQ = createQuery(
    () => ({
      queryKey: [...INSTANCE_STATUS_KEY, host],
      queryFn: skipToken as typeof skipToken,
      staleTime: Infinity,
      gcTime: Infinity,
    }),
    () => client,
  );
  const message = $derived.by(() => {
    const status = statusQ.data as InstanceHostStatus | undefined;
    return status?.status === "offline" || status?.status === "error"
      ? `Cannot reach this node${status.error ? `: ${status.error}` : ""}`
      : "";
  });
  return {
    get message() {
      return message;
    },
  };
}

/**
 * The messages of failed stops. A message stays until the next list change after it, the next stop (`hideAll`), or 10
 * seconds.
 */
export function createStopErrors(failures: () => { key: number; message: string }[], listTime: () => number) {
  // The value is the list time at the error (-1: hidden). Failures that are already in the cache at mount are old.
  const shownAt = new SvelteMap<number, number>(
    untrack(() => failures().map((failure) => [failure.key, -1] as [number, number])),
  );
  let hideTick = $state(0);
  const hideTimers: ReturnType<typeof setTimeout>[] = [];

  const hide = (key: number) => {
    shownAt.set(key, -1);
    hideTick++;
  };

  $effect(() => () => {
    for (const timer of hideTimers) clearTimeout(timer);
  });
  $effect(() => {
    for (const failure of failures())
      if (!untrack(() => shownAt.has(failure.key))) {
        shownAt.set(failure.key, untrack(listTime));
        hideTimers.push(
          setTimeout(() => {
            hide(failure.key);
          }, STOP_ERROR_MS),
        );
      }
  });
  const messages = $derived.by(() => {
    void hideTick;
    return failures()
      .filter((failure) => listTime() <= (shownAt.get(failure.key) ?? Infinity))
      .map((failure) => failure.message);
  });
  return {
    get messages() {
      return messages;
    },
    hideAll() {
      for (const failure of failures()) hide(failure.key);
    },
  };
}
