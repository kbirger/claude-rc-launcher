import { Hono } from "hono";
import { readJson } from "../../shared/requests";
import type { NodeService } from "../NodeService";
import { parseUpdateRequest } from "../requests";

/** The routes of one host about the host itself: `GET /node`, and `POST /update` that updates it. */
export function nodeApi(service: NodeService): Hono {
  const hono = new Hono();

  hono.get("/node", async (context) => context.json(await service.describe()));
  hono.post("/update", async (context) => {
    const { release } = parseUpdateRequest(await readJson(context));
    const report = await service.update(release);
    // 202: the watchdog restarts the service a moment after this answer is sent.
    return context.json(report, report.status === "restarting" ? 202 : 200);
  });
  return hono;
}
