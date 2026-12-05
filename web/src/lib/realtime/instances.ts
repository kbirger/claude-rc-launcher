import type { QueryClient } from "@tanstack/svelte-query";
import { lastReadAt, pushedLists, unsupportedHosts, type Instance } from "../features/instances/api";
import { keepStream } from "./stream";

type StreamOptions = Omit<Parameters<typeof keepStream>[0], "url" | "name" | "listeners" | "onOpen">;

export type InstanceHostStatus = {
  id: string;
  name: string;
  status: "ok" | "offline" | "error" | "loading" | "unsupported";
  error?: string;
  scannedAt?: string;
};
type HostPart = { host: InstanceHostStatus; instances: Instance[] };

/** The status of one host in the stream is under `[...INSTANCE_STATUS_KEY, host]`. */
export const INSTANCE_STATUS_KEY = ["instance-status"] as const;

/** An older node sends no list, so the page polls it from now on. */
function pollFrom(client: QueryClient, id: string) {
  if (unsupportedHosts.has(id)) return;
  unsupportedHosts.add(id);
  // A new read makes the query look at its poll interval again.
  void client.invalidateQueries({ queryKey: ["instances", id] });
}

const isComplete = (part: HostPart) => !!part?.host && Array.isArray(part.instances);

// A list that the node took before the last read can still hold an instance that was stopped since.
const isOutdated = (readAt: string | null | undefined, scannedAt: string | null | undefined) =>
  !!readAt && !!scannedAt && scannedAt < readAt;

function apply(client: QueryClient, part: HostPart) {
  if (!isComplete(part)) return;
  const { id, status, scannedAt } = part.host;
  client.setQueryData([...INSTANCE_STATUS_KEY, id], part.host);

  if (status === "unsupported") {
    pollFrom(client, id);
    return;
  }

  unsupportedHosts.delete(id);
  const readAt = lastReadAt.get(id);
  if (status !== "ok" || isOutdated(readAt, scannedAt)) return;
  if (scannedAt) pushedLists.set(id, { scannedAt, instances: part.instances });
  client.setQueryData<Instance[]>(["instances", id], part.instances);
}

/**
 * The hub instances stream (`GET /api/instances/events`), counted: the first `acquire` opens it, the last release
 * closes it. Each release counts once. It writes the lists into the `["instances", host]` queries.
 */
export function createInstancesStream(options: { client: QueryClient } & StreamOptions): { acquire(): () => void } {
  const { client, ...rest } = options;
  let count = 0;
  let stop: (() => void) | undefined;
  // The status has no query function and must outlive a page change.
  client.setQueryDefaults(INSTANCE_STATUS_KEY, { gcTime: Infinity });

  const listen = (read: (value: unknown) => void) => (data: string) => {
    try {
      read(JSON.parse(data));
    } catch {
      // An event that does not parse is skipped. The next event brings the state.
    }
  };

  const start = () =>
    keepStream({
      ...rest,
      url: "/api/instances/events",
      name: "instances stream",
      listeners: {
        snapshot: listen((value) => {
          for (const part of (value as { hosts: HostPart[] }).hosts) apply(client, part);
        }),
        host: listen((value) => {
          apply(client, value as HostPart);
        }),
      },
    });

  return {
    acquire() {
      if (count++ === 0) stop = start();
      let released = false;

      return () => {
        if (released) return;
        released = true;

        if (--count === 0) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

const streams = new WeakMap<QueryClient, { acquire(): () => void }>();

/** Holds the one instances stream of `client` until the returned release is called. A page calls it at mount. */
export function connectInstances(client: QueryClient): () => void {
  let stream = streams.get(client);

  if (!stream) {
    stream = createInstancesStream({ client });
    streams.set(client, stream);
  }

  return stream.acquire();
}
