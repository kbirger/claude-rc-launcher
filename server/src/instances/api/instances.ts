import { Hono } from "hono";
import type { Context } from "hono";
import type { Config } from "../../config";
import { BackgroundSessions } from "../../sessions";
import { HostPlatform } from "../../shared/HostPlatform";
import { HttpError } from "../../shared/HttpError";
import { readJson } from "../../shared/requests";
import type { Cloner } from "../cloner";
import { InstanceList } from "../InstanceList";
import { InstanceStarter } from "../InstanceStarter";
import { parseSettingsPatch, parseStartRequest } from "../requests";
import { settingsFromArgs, settingsHelpFor } from "../settings";
import type { Instances } from "../types";
import { listInstancesRoute } from "./list";

const ID_RE = /^[0-9a-f]{12}$/;
const DEFAULT_LOG_LINES = 100;

/** The routes that call one optional method of the backend with the id and answer 204. */
const ACTIONS = [
  { route: "pause", method: "pause", unsupported: "pause is not supported on this node" },
  { route: "resume", method: "resume", unsupported: "resume is not supported on this node" },
  { route: "restart", method: "restart", unsupported: "restart is not supported on this node" },
] as const;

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

function mountActions(hono: Hono, instances: Instances): void {
  for (const action of ACTIONS) {
    hono.post(`/instances/:id/${action.route}`, async (context) => {
      const id = instanceIdOf(context);
      const run = instances[action.method]?.bind(instances);
      if (!run) throw new HttpError(501, action.unsupported);
      await run(id);
      return context.body(null, 204);
    });
  }
}

export interface InstancesApiOptions {
  cfg: Config;
  instances: Instances;
  cloner?: Cloner | undefined;
  /** Whether SSH requests work on the node. The settings help offers the SSH setting only then. */
  sshUsable: () => Promise<boolean>;
}

/** The routes of the instances of one host: list, start, stop, pause, resume, restart, settings and logs. */
export function instancesApi(options: InstancesApiOptions): Hono {
  const { cfg, instances, cloner } = options;
  const hono = new Hono();
  const starter = new InstanceStarter({ instances, roots: cfg.roots, cloner });

  hono.get("/instances", listInstancesRoute(new InstanceList(instances, new BackgroundSessions(instances))));
  hono.post("/instances", async (context) =>
    context.json(await starter.start(parseStartRequest(await readJson(context))), 201),
  );
  hono.delete("/instances/:id", async (context) => {
    await instances.stop(instanceIdOf(context));
    return context.body(null, 204);
  });
  mountActions(hono, instances);
  // The defaults are what a start that names no settings gets: the operator list claude_rc_args decides them.
  hono.get("/instance-settings", async (context) =>
    context.json({
      ...settingsHelpFor(await options.sshUsable(), HostPlatform.current().name === "linux"),
      defaults: settingsFromArgs(cfg.claudeRcArgs),
    }),
  );
  hono.patch("/instances/:id", async (context) => {
    const id = instanceIdOf(context);
    const patch = parseSettingsPatch(await readJson(context));
    if (!instances.update) throw new HttpError(501, "settings are not supported on this node");
    return context.json(await instances.update(id, patch));
  });
  hono.get("/instances/:id/logs", async (context) => {
    const id = instanceIdOf(context);
    const lines = logLinesOf(context.req.query("lines"));
    return context.json({ log: await instances.logs(id, lines) });
  });
  return hono;
}
