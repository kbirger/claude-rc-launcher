import type { Context } from "hono";
import type { SessionIndex } from "../../SessionIndex";

/** `GET /sessions` of one host: the cached list of the sessions of all its instances. */
export function localSessionsRoute(index: Pick<SessionIndex, "get">) {
  return async (context: Context) => context.json(await index.get());
}
