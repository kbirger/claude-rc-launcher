import { Hono } from "hono";
import type { Config } from "../../config";
import type { AppLogin } from "../AppLogin";
import type { AppSessionAuth } from "../AppSessionAuth";
import { requireUser } from "../oidc";
import type { OidcLoginFlow } from "../OidcLoginFlow";
import type { UserAuthStrategy } from "../user";
import { appRedeem, appRenew, appStart } from "./handlers/app";
import { callback, login, logout } from "./handlers/oidc";
import type { OidcVariables } from "./handlers/oidc";

/** The login parts of the Android app. Without them the app routes answer 404 or 401. */
interface AppParts {
  appLogin?: AppLogin;
  appSessions?: AppSessionAuth;
}

function authRoutes(cfg: Config, flow: OidcLoginFlow, parts: AppParts): Hono<{ Variables: OidcVariables }> {
  const app = new Hono<{ Variables: OidcVariables }>();

  app.use("*", async (context, next) => {
    context.set("oidcCfg", cfg);
    context.set("oidcFlow", flow);
    if (parts.appLogin) context.set("appLogin", parts.appLogin);
    if (parts.appSessions) context.set("appSessions", parts.appSessions);
    await next();
  });
  app.get("/login", login);
  app.get("/callback", callback);
  app.get("/logout", logout);
  app.get("/app/start", appStart);
  app.post("/app/redeem", appRedeem);
  app.post("/app/renew", appRenew);

  return app;
}

/** `now` is the clock of the session check. The flow has its own. */
export function oidcUserAuth(
  options: AppParts & { cfg: Config; flow: OidcLoginFlow; now?: () => number },
): UserAuthStrategy {
  const { cfg, flow, appLogin, appSessions, now = Date.now } = options;

  // The strategy holds a plain router, so the typed one is mounted in one.
  const routes: Hono = new Hono();
  routes.route("/", authRoutes(cfg, flow, { appLogin, appSessions }));

  return { routes, middleware: requireUser(cfg, now), ...(appSessions ? { appSessions } : {}) };
}
