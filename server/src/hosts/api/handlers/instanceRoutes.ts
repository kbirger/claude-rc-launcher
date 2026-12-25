import { parseMkdirRequest, parseRestartRequest, parseSettingsPatch, parseStartRequest } from "../../../instances";
import { HttpError } from "../../../shared/HttpError";
import { readJson, readOptionalJson } from "../../../shared/requests";
import { runAudited } from "../../auditedcall";
import { UPDATE_TIMEOUT_MS } from "../constants";
import { forwarded, forwardedJson } from "./remote";
import type { RemoteContext, RemoteRoute } from "./remote";

const timeout = (context: RemoteContext) => ({ timeoutMs: context.var.forwardKit.requestTimeoutMs });

const instancePath = (context: RemoteContext) => `/api/instances/${context.var.forwardKit.instanceId(context)}`;

export const remoteList = forwarded((context, hostClient) =>
  hostClient.call("GET", "/api/instances", timeout(context)),
);

export const remoteStart = forwarded(async (context, hostClient) => {
  const json = parseStartRequest(await readJson(context));

  return hostClient.call("POST", "/api/instances", { json, ...timeout(context) });
});

export const remoteDelete = forwarded((context, hostClient) =>
  hostClient.call("DELETE", instancePath(context), timeout(context)),
);

export function remoteAction(action: "pause" | "resume"): RemoteRoute {
  return forwarded((context, hostClient) =>
    hostClient.call("POST", `${instancePath(context)}/${action}`, timeout(context)),
  );
}

export const remoteRestart = forwarded(async (context, hostClient) => {
  const json = parseRestartRequest(await readOptionalJson(context));

  return hostClient.call("POST", `${instancePath(context)}/restart`, { json, timeoutMs: UPDATE_TIMEOUT_MS });
});

/** A settings change can take about 60 seconds on a node. */
export const remoteSettings = forwardedJson(async (context, hostClient) => {
  // A bad body is 400 here and never reaches the node. Then only the generic audit line is written.
  const json = parseSettingsPatch(await readJson(context));
  const { forwardKit: kit, remoteAudit: audit } = context.var;
  const target = { user: kit.userOf(context), host: kit.clientOf(context).id, instance: kit.instanceId(context) };
  const call = () => hostClient.call("PATCH", instancePath(context), { json, timeoutMs: UPDATE_TIMEOUT_MS });

  return runAudited(call, audit.settings(target, json));
});

export const remoteSettingsHelp = forwardedJson((context, hostClient) =>
  hostClient.call("GET", "/api/instance-settings", timeout(context)),
);

export const remoteLogs = forwarded((context, hostClient) => {
  const id = context.var.forwardKit.instanceId(context);
  const lines = context.req.query("lines");
  if (lines !== undefined && !/^-?\d+$/.test(lines)) throw new HttpError(400, "lines must be an integer");

  return hostClient.call("GET", `/api/instances/${id}/logs`, {
    ...(lines !== undefined ? { query: { lines } } : {}),
    ...timeout(context),
  });
});

export const remoteFolders = forwarded((context, hostClient) => {
  const path = context.req.query("path");
  const user = context.req.query("user");
  if (user === "") throw new HttpError(400, "user must not be empty");
  const query = {
    ...(path !== undefined ? { path: path } : {}),
    ...(user !== undefined ? { user: user } : {}),
  };

  return hostClient.call("GET", "/api/fs", { ...(Object.keys(query).length ? { query } : {}), ...timeout(context) });
});

export const remoteUsers = forwarded((context, hostClient) => hostClient.call("GET", "/api/users", timeout(context)));

export const remoteMakeFolder = forwarded(async (context, hostClient) => {
  const json = parseMkdirRequest(await readJson(context));

  return hostClient.call("POST", "/api/fs/mkdir", { json, ...timeout(context) });
});
