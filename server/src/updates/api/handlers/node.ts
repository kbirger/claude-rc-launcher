import type { Handler } from "hono";
import { readJson } from "../../../shared/requests";
import type { NodeService } from "../../NodeService";
import { parseUpdateRequest } from "../../requests";

/** What the router puts on the context for these handlers. */
export interface NodeVariables {
  nodeService: Pick<NodeService, "describe" | "update">;
}

type Route = Handler<{ Variables: NodeVariables }>;

export const describeNode: Route = async (context) => context.json(await context.var.nodeService.describe());

export const updateNode: Route = async (context) => {
  const { release } = parseUpdateRequest(await readJson(context));
  const report = await context.var.nodeService.update(release);

  // 202: the watchdog restarts the service a moment after this answer is sent.
  return context.json(report, report.status === "restarting" ? 202 : 200);
};
