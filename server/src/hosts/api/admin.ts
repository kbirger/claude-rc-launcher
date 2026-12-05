import { Hono } from "hono";
import { addHost, auditHostChange, probeHost, removeHost, renameHost } from "./handlers/admin";
import type { HostAdminVariables } from "./handlers/admin";

/** Host management for the CLI: read a node certificate, add, rename and remove a managed host. */
export function hostAdminApi(deps: {
  registry: HostAdminVariables["adminRegistry"];
  enrollment: HostAdminVariables["adminEnrollment"];
}): Hono<{ Variables: HostAdminVariables }> {
  const hono = new Hono<{ Variables: HostAdminVariables }>();

  hono.use("*", async (context, next) => {
    context.set("adminRegistry", deps.registry);
    context.set("adminEnrollment", deps.enrollment);
    await next();
  });
  hono.post("/probe", probeHost);
  hono.post("/", auditHostChange, addHost);
  hono.patch("/:id", auditHostChange, renameHost);
  hono.delete("/:id", auditHostChange, removeHost);

  return hono;
}
