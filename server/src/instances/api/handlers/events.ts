// The browser stream of the instance lists: `GET /api/instances/events`.
import type { Context } from "hono";
import type { Timers } from "../../../shared/PollSource";
import { StoreStream } from "../../../shared/StoreStream";
import type { StreamedStore, Viewers } from "../../../shared/StoreStream";
import type { InstanceHostPart } from "../../InstancesStore";

export function instancesEvents(options: {
  store: StreamedStore<InstanceHostPart>;
  viewers: Viewers;
  keepaliveMs?: number;
  timers?: Timers;
}): (context: Context) => Response {
  return new StoreStream<InstanceHostPart>({ name: "instances", ...options }).handle;
}
