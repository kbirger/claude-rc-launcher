import { Hono } from "hono";
import { cliConfig } from "./handlers/cli";
import type { CliConfigVariables } from "./handlers/cli";

/** Public values that the CLI needs to start a login. Contains no secret. */
export function cliConfigRoute(options: CliConfigVariables["cliLogin"]): Hono<{ Variables: CliConfigVariables }> {
  const hono = new Hono<{ Variables: CliConfigVariables }>();

  hono.use("*", async (context, next) => {
    context.set("cliLogin", options);
    await next();
  });
  hono.get("/", cliConfig);

  return hono;
}
