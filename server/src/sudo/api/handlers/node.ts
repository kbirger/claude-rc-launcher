import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import type { SudoNodeOptions } from "../../node/types";

/** What the router puts on the context for these handlers. */
export interface SudoNodeVariables {
  sudoBroker: SudoNodeOptions["broker"];
}

type Route = Handler<{ Variables: SudoNodeVariables }>;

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

export const setLink: Route = async (context) => {
  const id = requestId(context.req.param("id") ?? "");
  const body = await readObject(context);
  const url = linkOf(body.url);
  if (!context.var.sudoBroker.link(id, url)) throw new HttpError(404, "unknown request");

  return context.body(null, 204);
};

export const setTicket: Route = async (context) => {
  const id = requestId(context.req.param("id") ?? "");
  const body = await readObject(context);
  const token = nonEmptyText(body.token, "token");
  if (!context.var.sudoBroker.ticket(id, token)) throw new HttpError(404, "unknown request");

  return context.body(null, 204);
};

export const refuseRequest: Route = async (context) => {
  const id = requestId(context.req.param("id") ?? "");
  const body = await readObject(context);
  if (typeof body.reason !== "string") throw new HttpError(400, "reason must be a string");
  const broker = context.var.sudoBroker;
  if (!broker.isWaiting(id)) throw new HttpError(404, "unknown request");
  broker.reject(id, body.reason);

  return context.body(null, 204);
};
