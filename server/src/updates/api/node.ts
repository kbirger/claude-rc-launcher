import { Hono } from "hono";
import { describeNode, updateNode } from "./handlers/node";
import type { NodeVariables } from "./handlers/node";

/** The routes of one host about the host itself: `GET /node`, and `POST /update` that updates it. */
export function nodeApi(service: NodeVariables["nodeService"]): Hono<{ Variables: NodeVariables }> {
  const hono = new Hono<{ Variables: NodeVariables }>();

  hono.use("*", async (context, next) => {
    context.set("nodeService", service);
    await next();
  });
  hono.get("/node", describeNode);
  hono.post("/update", updateNode);

  return hono;
}
