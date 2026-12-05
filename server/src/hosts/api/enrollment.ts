import { Hono } from "hono";
import { enrollmentKeys } from "./handlers/enrollment";
import type { EnrollmentVariables } from "./handlers/enrollment";

/** What a node needs to accept this hub: the hub's public key. Nothing else is reported. */
export function enrollmentApi(options: { hubKeys: string[] }): Hono<{ Variables: EnrollmentVariables }> {
  const hono = new Hono<{ Variables: EnrollmentVariables }>();

  hono.use("*", async (context, next) => {
    context.set("enrollmentKeys", options.hubKeys);
    await next();
  });
  hono.get("/", enrollmentKeys);

  return hono;
}
