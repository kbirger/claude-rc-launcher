// `GET /instances` of one host.
import type { Context } from "hono";
import { INSTANCES_READ_HEADER } from "../../shared/instancesread";
import type { InstanceList } from "../InstanceList";

export function listInstancesRoute(list: Pick<InstanceList, "read">) {
  return async (context: Context) => {
    const { readAt, instances } = await list.read();
    context.header(INSTANCES_READ_HEADER, readAt);
    return context.json(instances);
  };
}
