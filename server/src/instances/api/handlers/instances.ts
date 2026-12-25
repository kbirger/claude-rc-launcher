import type { Context, Handler } from "hono";
import type { Config } from "../../../config";
import { HostPlatform } from "../../../shared/HostPlatform";
import { HttpError } from "../../../shared/HttpError";
import { INSTANCES_READ_HEADER } from "../../../shared/instancesread";
import { readJson, readOptionalJson } from "../../../shared/requests";
import type { InstanceList } from "../../InstanceList";
import type { InstanceStarter } from "../../InstanceStarter";
import { parseRestartRequest, parseSettingsPatch, parseStartRequest } from "../../requests";
import { settingsFromArgs, settingsHelpFor } from "../../settings";
import type { Instances } from "../../types";

/** What the router puts on the context for these handlers. */
export interface InstancesVariables {
  instanceCfg: Config;
  instanceBackend: Instances;
  /** Whether SSH requests work on the node. The settings help offers the SSH setting only then. */
  instanceSshUsable: () => Promise<boolean>;
  instanceStarter: Pick<InstanceStarter, "start">;
  instanceList: Pick<InstanceList, "read">;
}

type Route = Handler<{ Variables: InstancesVariables }>;

const ID_RE = /^[0-9a-f]{12}$/;
const DEFAULT_LOG_LINES = 100;

/** The id in the path of the request. */
function instanceIdOf(context: Context): string {
  const id = context.req.param("id") ?? "";
  if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");

  return id;
}

/** `?lines=`: a whole number, 100 when it is left out. */
function logLinesOf(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LOG_LINES;
  if (!/^-?\d+$/.test(raw)) throw new HttpError(400, "lines must be an integer");

  return Number.parseInt(raw, 10);
}

export const listInstances: Route = async (context) => {
  const { readAt, instances } = await context.var.instanceList.read();
  context.header(INSTANCES_READ_HEADER, readAt);

  return context.json(instances);
};

export const startInstance: Route = async (context) =>
  context.json(await context.var.instanceStarter.start(parseStartRequest(await readJson(context))), 201);

export const stopInstance: Route = async (context) => {
  await context.var.instanceBackend.stop(instanceIdOf(context));

  return context.body(null, 204);
};

/** A route that calls one optional method of the backend with the id and answers 204. */
export function instanceAction(method: "pause" | "resume"): Route {
  return async (context) => {
    const id = instanceIdOf(context);
    const backend = context.var.instanceBackend;
    const run = backend[method]?.bind(backend);
    if (!run) throw new HttpError(501, `${method} is not supported on this node`);
    await run(id);

    return context.body(null, 204);
  };
}

export const restartInstance: Route = async (context) => {
  const id = instanceIdOf(context);
  const { addTrust } = parseRestartRequest(await readOptionalJson(context));
  const backend = context.var.instanceBackend;
  if (!backend.restart) throw new HttpError(501, "restart is not supported on this node");
  await backend.restart(id, addTrust);

  return context.body(null, 204);
};

/** The defaults are what a start that names no settings gets: the operator list claude_rc_args decides them. */
export const instanceSettings: Route = async (context) =>
  context.json({
    ...settingsHelpFor(await context.var.instanceSshUsable(), HostPlatform.current().sudoRequests),
    defaults: settingsFromArgs(context.var.instanceCfg.claudeRcArgs),
  });

export const patchInstance: Route = async (context) => {
  const id = instanceIdOf(context);
  const patch = parseSettingsPatch(await readJson(context));
  const backend = context.var.instanceBackend;
  if (!backend.update) throw new HttpError(501, "settings are not supported on this node");

  return context.json(await backend.update(id, patch));
};

export const instanceLogs: Route = async (context) => {
  const id = instanceIdOf(context);
  const lines = logLinesOf(context.req.query("lines"));

  return context.json({ log: await context.var.instanceBackend.logs(id, lines) });
};
