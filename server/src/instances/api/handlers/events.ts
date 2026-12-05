// The browser stream of the instance lists: `GET /api/instances/events`.
import type { Context } from "hono";
import type { Timers } from "../../../shared/PollSource";
import { StoreStream } from "../../../shared/StoreStream";
import type { Viewers } from "../../../shared/StoreStream";
import type { InstanceHostPart, InstancesStore } from "../../InstancesStore";

export function instancesEvents(options: {
  store: Pick<InstancesStore, "answer" | "subscribe">;
  viewers: Viewers;
  keepaliveMs?: number;
  timers?: Timers;
}): (context: Context) => Response {
  return new StoreStream<InstanceHostPart>({ name: "instances", ...options }).handle;
}
