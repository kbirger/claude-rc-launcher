import { Hono } from "hono";
import type { Config } from "../../config";
import type { AppLogin } from "../AppLogin";
import { requireUser } from "../oidc";
import type { OidcLoginFlow } from "../OidcLoginFlow";
import type { UserAuthStrategy } from "../user";
import { appRedeem, appStart } from "./handlers/app";
import { callback, login, logout } from "./handlers/oidc";
import type { OidcVariables } from "./handlers/oidc";

function authRoutes(cfg: Config, flow: OidcLoginFlow, appLogin?: AppLogin): Hono<{ Variables: OidcVariables }> {
  const app = new Hono<{ Variables: OidcVariables }>();

  app.use("*", async (context, next) => {
    context.set("oidcCfg", cfg);
    context.set("oidcFlow", flow);
    if (appLogin) context.set("appLogin", appLogin);
    await next();
  });
  app.get("/login", login);
  app.get("/callback", callback);
  app.get("/logout", logout);
  app.get("/app/start", appStart);
  app.post("/app/redeem", appRedeem);

  return app;
}

/** `now` is the clock of the session check. The flow has its own. */
export function oidcUserAuth(options: {
  cfg: Config;
  flow: OidcLoginFlow;
  appLogin?: AppLogin;
  now?: () => number;
}): UserAuthStrategy {
  const { cfg, flow, appLogin, now = Date.now } = options;

  // The strategy holds a plain router, so the typed one is mounted in one.
  const routes: Hono = new Hono();
  routes.route("/", authRoutes(cfg, flow, appLogin));

  return { routes, middleware: requireUser(cfg, now) };
}
