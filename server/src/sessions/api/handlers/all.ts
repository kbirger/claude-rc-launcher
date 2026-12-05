import type { Handler } from "hono";
import type { SessionsStore } from "../../SessionsStore";

/** What the router puts on the context for these handlers. */
export interface AllSessionsVariables {
  allSessionsStore: Pick<SessionsStore, "answer">;
}

export const allSessions: Handler<{ Variables: AllSessionsVariables }> = (context) =>
  context.json(context.var.allSessionsStore.answer());
