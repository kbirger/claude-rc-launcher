import { Hono } from "hono";
import type { Config } from "../../config";
import type { AppLogin } from "../AppLogin";
import type { AppSessionAuth } from "../AppSessionAuth";
import type { BrowserStep } from "../BrowserStep";
import { requireUser } from "../oidc";
import type { OidcLoginFlow } from "../OidcLoginFlow";
import type { UserAuthStrategy } from "../user";
import { appRedeem, appRenew, appStart, appStep } from "./handlers/app";
import { callback, login, logout } from "./handlers/oidc";
import type { OidcVariables } from "./handlers/oidc";

/** The login parts of the Android app. Without them the app routes answer 404 or 401. */
interface AppParts {
  appLogin?: AppLogin;
  appSessions?: AppSessionAuth;
  browserSteps?: BrowserStep;
}

function authRoutes(cfg: Config, flow: OidcLoginFlow, parts: AppParts): Hono<{ Variables: OidcVariables }> {
  const app = new Hono<{ Variables: OidcVariables }>();

  app.use("*", async (context, next) => {
    context.set("oidcCfg", cfg);
    context.set("oidcFlow", flow);
    if (parts.appLogin) context.set("appLogin", parts.appLogin);
    if (parts.appSessions) context.set("appSessions", parts.appSessions);
    if (parts.browserSteps) context.set("browserSteps", parts.browserSteps);
    await next();
  });
  app.get("/login", login);
  app.get("/callback", callback);
  app.get("/logout", logout);
  app.get("/app/start", appStart);
  app.post("/app/redeem", appRedeem);
  app.post("/app/renew", appRenew);
  app.get("/step", appStep);

  return app;
}

/** `now` is the clock of the session check. The flow has its own. */
export function oidcUserAuth(
  options: AppParts & { cfg: Config; flow: OidcLoginFlow; now?: () => number },
): UserAuthStrategy {
  const { cfg, flow, now = Date.now, ...parts } = options;

  // The strategy holds a plain router, so the typed one is mounted in one.
  const routes: Hono = new Hono();
  routes.route("/", authRoutes(cfg, flow, parts));

  return {
    routes,
    middleware: requireUser(cfg, now),
    ...(parts.appSessions ? { appSessions: parts.appSessions } : {}),
    ...(parts.browserSteps ? { browserSteps: parts.browserSteps } : {}),
  };
}
