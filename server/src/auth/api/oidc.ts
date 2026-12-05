import { Hono } from "hono";
import type { Config } from "../../config";
import { requireUser } from "../oidc";
import type { OidcLoginFlow } from "../OidcLoginFlow";
import type { UserAuthStrategy } from "../user";
import { callback, login, logout } from "./handlers/oidc";
import type { OidcVariables } from "./handlers/oidc";

function authRoutes(cfg: Config, flow: OidcLoginFlow): Hono<{ Variables: OidcVariables }> {
  const app = new Hono<{ Variables: OidcVariables }>();

  app.use("*", async (context, next) => {
    context.set("oidcCfg", cfg);
    context.set("oidcFlow", flow);
    await next();
  });
  app.get("/login", login);
  app.get("/callback", callback);
  app.get("/logout", logout);

  return app;
}

/** `now` is the clock of the session check. The flow has its own. */
export function oidcUserAuth(options: { cfg: Config; flow: OidcLoginFlow; now?: () => number }): UserAuthStrategy {
  const { cfg, flow, now = Date.now } = options;

  // The strategy holds a plain router, so the typed one is mounted in one.
  const routes: Hono = new Hono();
  routes.route("/", authRoutes(cfg, flow));

  return { routes, middleware: requireUser(cfg, now) };
}
