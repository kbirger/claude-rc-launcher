import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Config } from "../../config";
import { isSecure, oidcOf, requireUser, SESSION_COOKIE } from "../oidc";
import type { OidcClient } from "../oidc";
import { OidcLoginFlow, parseSavedState } from "../OidcLoginFlow";
import type { UserAuthStrategy } from "../user";

const STATE_COOKIE = "oidc_state";
const STATE_TTL_S = 10 * 60;

const LOGIN_UNAVAILABLE_PAGE =
  '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Login unavailable</title><h1>Identity provider unavailable</h1><p>The identity provider could not be reached. Try again in a moment.</p><p><a href="/auth/login">Retry</a></p>';

function authRoutes(cfg: Config, oidc: OidcClient, now: () => number = Date.now): Hono {
  const app = new Hono();
  const flow = new OidcLoginFlow(cfg, oidc, now);
  const secure = isSecure(cfg);
  const clearState = (context: Parameters<typeof deleteCookie>[0]) =>
    deleteCookie(context, STATE_COOKIE, { path: "/auth", secure });

  app.get("/login", async (context) => {
    const start = await flow.start();
    if (!start) return context.html(LOGIN_UNAVAILABLE_PAGE, 502);

    await setSignedCookie(context, STATE_COOKIE, start.savedState, oidcOf(cfg).sessionSecret, {
      path: "/auth",
      httpOnly: true,
      sameSite: "Lax",
      secure,
      maxAge: STATE_TTL_S,
    });
    return context.redirect(start.location, 302);
  });

  app.get("/callback", async (context) => {
    const raw = await getSignedCookie(context, oidcOf(cfg).sessionSecret, STATE_COOKIE);
    const outcome = await flow.finish(
      parseSavedState(raw),
      context.req.query("state"),
      new URL(context.req.url).search,
    );
    clearState(context);
    if (outcome.kind === "failed") return context.json({ error: outcome.message }, 400);
    if (outcome.kind === "refused") return context.json({ error: outcome.message }, 403);

    await setSignedCookie(context, SESSION_COOKIE, outcome.session, oidcOf(cfg).sessionSecret, {
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
      secure,
      maxAge: flow.sessionTtlS,
    });
    return context.redirect("/", 302);
  });

  app.get("/logout", async (context) => {
    deleteCookie(context, SESSION_COOKIE, { path: "/", secure });
    const endSession = await flow.endSessionUrl();
    return context.redirect(endSession ?? "/", 302);
  });

  return app;
}

export function oidcUserAuth(cfg: Config, oidc: OidcClient, now: () => number = Date.now): UserAuthStrategy {
  return { routes: authRoutes(cfg, oidc, now), middleware: requireUser(cfg, now) };
}
