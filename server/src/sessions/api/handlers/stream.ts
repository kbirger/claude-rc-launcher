/*
 * The browser stream of the hub session list: `GET /api/sessions/events`. It sends the store answer as `snapshot`, then one
 * `host` event for each change of one host. A store reset (a host added or removed) sends a new `snapshot`. Each open
 * stream is one viewer of the beat loop, so the nodes scan fast only while somebody looks.
 */
import type { Context } from "hono";
import type { Timers } from "../../../shared/PollSource";
import { StoreStream } from "../../../shared/StoreStream";
import type { StreamedStore, Viewers } from "../../../shared/StoreStream";
import type { HostPart } from "../../SessionsStore";

export function sessionsStream(options: {
  store: StreamedStore<HostPart>;
  viewers: Viewers;
  keepaliveMs?: number;
  timers?: Timers;
}): (context: Context) => Response {
  return new StoreStream<HostPart>({ name: "sessions", ...options }).handle;
}
