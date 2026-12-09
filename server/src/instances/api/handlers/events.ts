// The browser stream of the instance lists: `GET /api/instances/events`.
import type { Context } from "hono";
import type { MonoTypeOperatorFunction } from "rxjs";
import type { SseMessage } from "../../../shared/SseEdge";
import { StoreStream } from "../../../shared/StoreStream";
import type { StreamedStore } from "../../../shared/StoreStream";
import type { Timers } from "../../../shared/timers";
import type { InstanceHostPart, InstancesSnapshot } from "#contracts/instances";

export function instancesEvents(options: {
  store: StreamedStore<InstancesSnapshot, InstanceHostPart>;
  watched: MonoTypeOperatorFunction<SseMessage>;
  keepaliveMs?: number;
  timers?: Timers;
}): (context: Context) => Response {
  return new StoreStream<InstancesSnapshot, InstanceHostPart>({ name: "instances", ...options }).handle;
}
