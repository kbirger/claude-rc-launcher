import type { Context, Hono } from "hono";
import { parseMkdirRequest, parseSettingsPatch, parseStartRequest } from "../../instances";
import { HttpError } from "../../shared/HttpError";
import { readJson } from "../../shared/requests";
import { runAudited } from "../auditedcall";
import type { HostAuditLog } from "../HostAuditLog";
import { UPDATE_TIMEOUT_MS } from "./constants";
import type { ForwardKit } from "./forwardkit";

const instancePath = (kit: ForwardKit, context: Context) => `/api/instances/${kit.instanceId(context)}`;

/** List, start, delete, pause, resume and restart. */
function lifecycleRoutes(remote: Hono, kit: ForwardKit): void {
  const { forward, requestTimeoutMs } = kit;
  const timeout = { timeoutMs: requestTimeoutMs };

  remote.get(
    "/instances",
    forward((_c, hostClient) => hostClient.call("GET", "/api/instances", timeout)),
  );
  remote.post(
    "/instances",
    forward(async (context, hostClient) => {
      const json = parseStartRequest(await readJson(context));
      return hostClient.call("POST", "/api/instances", { json, ...timeout });
    }),
  );
  remote.delete(
    "/instances/:id",
    forward((context, hostClient) => hostClient.call("DELETE", instancePath(kit, context), timeout)),
  );
  remote.post(
    "/instances/:id/pause",
    forward((context, hostClient) => hostClient.call("POST", `${instancePath(kit, context)}/pause`, timeout)),
  );
  remote.post(
    "/instances/:id/resume",
    forward((context, hostClient) => hostClient.call("POST", `${instancePath(kit, context)}/resume`, timeout)),
  );
  remote.post(
    "/instances/:id/restart",
    forward((context, hostClient) =>
      hostClient.call("POST", `${instancePath(kit, context)}/restart`, { timeoutMs: UPDATE_TIMEOUT_MS }),
    ),
  );
}

/** The settings of an instance, its audit line and its logs. A settings change can take about 60 seconds on a node. */
function settingsRoutes(remote: Hono, kit: ForwardKit, audit: HostAuditLog): void {
  const { forward, forwardJson, instanceId, requestTimeoutMs } = kit;

  remote.patch(
    "/instances/:id",
    forwardJson(async (context, hostClient) => {
      // A bad body is 400 here and never reaches the node. Then only the generic audit line is written.
      const json = parseSettingsPatch(await readJson(context));
      const target = { user: kit.userOf(context), host: kit.clientOf(context).id, instance: instanceId(context) };
      const call = () => hostClient.call("PATCH", instancePath(kit, context), { json, timeoutMs: UPDATE_TIMEOUT_MS });
      return runAudited(call, audit.settings(target, json));
    }),
  );
  remote.get(
    "/instance-settings",
    forwardJson((_c, hostClient) => hostClient.call("GET", "/api/instance-settings", { timeoutMs: requestTimeoutMs })),
  );
  remote.get(
    "/instances/:id/logs",
    forward((context, hostClient) => {
      const id = instanceId(context);
      const lines = context.req.query("lines");
      if (lines !== undefined && !/^-?\d+$/.test(lines)) throw new HttpError(400, "lines must be an integer");
      return hostClient.call("GET", `/api/instances/${id}/logs`, {
        ...(lines !== undefined ? { query: { lines } } : {}),
        timeoutMs: requestTimeoutMs,
      });
    }),
  );
}

/** The folders of a node and its users. */
function folderRoutes(remote: Hono, kit: ForwardKit): void {
  const { forward, requestTimeoutMs } = kit;

  remote.get(
    "/fs",
    forward((context, hostClient) => {
      const path = context.req.query("path");
      const user = context.req.query("user");
      if (user === "") throw new HttpError(400, "user must not be empty");
      const query = {
        ...(path !== undefined ? { path: path } : {}),
        ...(user !== undefined ? { user: user } : {}),
      };
      return hostClient.call("GET", "/api/fs", {
        ...(Object.keys(query).length ? { query } : {}),
        timeoutMs: requestTimeoutMs,
      });
    }),
  );
  remote.get(
    "/users",
    forward((_c, hostClient) => hostClient.call("GET", "/api/users", { timeoutMs: requestTimeoutMs })),
  );
  remote.post(
    "/fs/mkdir",
    forward(async (context, hostClient) => {
      const json = parseMkdirRequest(await readJson(context));
      return hostClient.call("POST", "/api/fs/mkdir", { json, timeoutMs: requestTimeoutMs });
    }),
  );
}

/** The routes of the instances of a node: lifecycle, settings and folders. */
export function instanceRoutes(remote: Hono, kit: ForwardKit, audit: HostAuditLog): void {
  lifecycleRoutes(remote, kit);
  settingsRoutes(remote, kit, audit);
  folderRoutes(remote, kit);
}
