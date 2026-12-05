import type { Handler } from "hono";

/** What the router puts on the context for this handler. */
export interface EnrollmentVariables {
  enrollmentKeys: string[];
}

export const enrollmentKeys: Handler<{ Variables: EnrollmentVariables }> = (context) =>
  context.json({ hub_keys: context.var.enrollmentKeys.map((public_key) => ({ public_key })) });
