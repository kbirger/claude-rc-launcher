import type { Hono } from "hono";
import {
  remoteSessionPermissions,
  remoteSessionRule,
  remoteUserPermissions,
  remoteUserRule,
} from "./handlers/permissionRoutes";
import type { RemoteVariables } from "./handlers/remote";

/** The permission rules of an instance and of a session: read them, and add or remove a rule. */
export function permissionRoutes(remote: Hono<{ Variables: RemoteVariables }>): void {
  remote.get("/instances/:id/permissions", remoteUserPermissions);
  remote.get("/instances/:id/sessions/:sid/permissions", remoteSessionPermissions);
  remote.post("/instances/:id/permissions/rules", remoteUserRule("POST"));
  remote.delete("/instances/:id/permissions/rules", remoteUserRule("DELETE"));
  remote.post("/instances/:id/sessions/:sid/permissions/rules", remoteSessionRule("POST"));
  remote.delete("/instances/:id/sessions/:sid/permissions/rules", remoteSessionRule("DELETE"));
}
