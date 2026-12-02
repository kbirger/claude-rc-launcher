import { Hono } from "hono";
import { HttpError } from "../../shared/HttpError";
import { readObject } from "../../shared/requests";
import type { SudoNodeOptions } from "../node/types";

// The routes of a node for sudo requests. The node CLI asks with the control socket and the node tells the hub with a
// `sudo.request` event. The hub answers with these routes: the link to sign in, then the ID token, or a refusal.

/** The id of a request: a UUID, but any short token is fine. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function requestId(value: string): string {
  if (!ID_RE.test(value)) throw new HttpError(404, "unknown request");
  return value;
}

/** A link goes to the terminal of a session: no white space and no control characters. */
function linkOf(value: unknown): string {
  if (typeof value !== "string" || value === "" || /[\s\p{Cc}]/u.test(value))
    throw new HttpError(400, "url must be one link without spaces or control characters");
  return value;
}

function nonEmptyText(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") throw new HttpError(400, `${name} must be a text`);
  return value;
}

export function sudoNodeApi(options: SudoNodeOptions): Hono {
  const { broker } = options;
  const app = new Hono();

  app.post("/requests/:id/link", async (context) => {
    const id = requestId(context.req.param("id"));
    const body = await readObject(context);
    const url = linkOf(body.url);
    if (!broker.link(id, url)) throw new HttpError(404, "unknown request");
    return context.body(null, 204);
  });

  app.post("/requests/:id/ticket", async (context) => {
    const id = requestId(context.req.param("id"));
    const body = await readObject(context);
    const token = nonEmptyText(body.token, "token");
    if (!broker.ticket(id, token)) throw new HttpError(404, "unknown request");
    return context.body(null, 204);
  });

  app.post("/requests/:id/reject", async (context) => {
    const id = requestId(context.req.param("id"));
    const body = await readObject(context);
    if (typeof body.reason !== "string") throw new HttpError(400, "reason must be a string");
    if (!broker.isWaiting(id)) throw new HttpError(404, "unknown request");
    broker.reject(id, body.reason);
    return context.body(null, 204);
  });

  return app;
}
