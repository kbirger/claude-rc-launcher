import { Hono } from "hono";
import {
  instanceAction,
  instanceLogs,
  instanceSettings,
  listInstances,
  patchInstance,
  restartInstance,
  startInstance,
  stopInstance,
} from "./handlers/instances";
import type { InstancesVariables } from "./handlers/instances";

export interface InstancesApiOptions {
  cfg: InstancesVariables["instanceCfg"];
  instances: InstancesVariables["instanceBackend"];
  sshUsable: InstancesVariables["instanceSshUsable"];
  starter: InstancesVariables["instanceStarter"];
  list: InstancesVariables["instanceList"];
}

/** The routes of the instances of one host: list, start, stop, pause, resume, restart, settings and logs. */
export function instancesApi(options: InstancesApiOptions): Hono<{ Variables: InstancesVariables }> {
  const hono = new Hono<{ Variables: InstancesVariables }>();

  hono.use("*", async (context, next) => {
    context.set("instanceCfg", options.cfg);
    context.set("instanceBackend", options.instances);
    context.set("instanceSshUsable", options.sshUsable);
    context.set("instanceStarter", options.starter);
    context.set("instanceList", options.list);
    await next();
  });
  hono.get("/instances", listInstances);
  hono.post("/instances", startInstance);
  hono.delete("/instances/:id", stopInstance);

  for (const action of ["pause", "resume"] as const) {
    hono.post(`/instances/:id/${action}`, instanceAction(action));
  }

  hono.post("/instances/:id/restart", restartInstance);

  hono.get("/instance-settings", instanceSettings);
  hono.patch("/instances/:id", patchInstance);
  hono.get("/instances/:id/logs", instanceLogs);

  return hono;
}
