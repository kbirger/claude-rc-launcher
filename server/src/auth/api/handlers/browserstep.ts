import type { Handler } from "hono";
import type { BrowserStep } from "../../BrowserStep";
import { userOf } from "../../user";

/** What the router puts on the context for this handler. */
export interface BrowserStepVariables {
  browserSteps: BrowserStep;
}

/** `POST /cli/api/browser-step {path}`: a link that logs a browser tab in as the caller and opens `path`. */
export const issueStep: Handler<{ Variables: BrowserStepVariables }> = async (context) => {
  const user = userOf(context);
  const body: Record<string, unknown> = await context.req.json<Record<string, unknown>>().catch(() => ({}));
  const issued = user && typeof body.path === "string" ? context.var.browserSteps.issue(user, body.path) : undefined;
  if (!issued) return context.json({ error: "not a page of the hub" }, 400);
  return context.json(issued);
};
