/*
 * The browser stream of the hub session list: `GET /api/sessions/events`. It sends the store answer as `snapshot`, then one
 * `host` event for each change of one host. A store reset (a host added or removed) sends a new `snapshot`. Each open
 * stream is one viewer of the hub heartbeat, so the nodes scan fast only while somebody looks.
 */
import type { Context } from "hono";
import type { MonoTypeOperatorFunction } from "rxjs";
import type { SseMessage } from "../../../shared/SseEdge";
import { StoreStream } from "../../../shared/StoreStream";
import type { StreamedStore } from "../../../shared/StoreStream";
import type { Timers } from "../../../shared/timers";
import type { AllSessions, HostPart } from "#contracts/sessions";

export function sessionsStream(options: {
  store: StreamedStore<AllSessions, HostPart>;
  watched: MonoTypeOperatorFunction<SseMessage>;
  keepaliveMs?: number;
  timers?: Timers;
}): (context: Context) => Response {
  return new StoreStream<AllSessions, HostPart>({ name: "sessions", ...options }).handle;
}
