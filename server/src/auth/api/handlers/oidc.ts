import type { Context, Handler } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Config } from "../../../config";
import type { AppLogin } from "../../AppLogin";
import type { AppSessionAuth } from "../../AppSessionAuth";
import type { BrowserStep } from "../../BrowserStep";
import { isSecure, oidcOf, SESSION_COOKIE } from "../../oidc";
import { parseSavedState } from "../../OidcLoginFlow";
import type { OidcLoginFlow } from "../../OidcLoginFlow";
import { appCallback } from "./app";
import { STATE_COOKIE, STATE_TTL_S } from "./state";

/** What the router puts on the context for these handlers. */
export interface OidcVariables {
  oidcCfg: Config;
  oidcFlow: OidcLoginFlow;
  /** The login of the Android app. Absent, the app routes answer 404. */
  appLogin?: AppLogin;
  appSessions?: AppSessionAuth;
  browserSteps?: BrowserStep;
}

type Route = Handler<{ Variables: OidcVariables }>;

const LOGIN_UNAVAILABLE_PAGE =
  '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Login unavailable</title><h1>Identity provider unavailable</h1><p>The identity provider could not be reached. Try again in a moment.</p><p><a href="/auth/login">Retry</a></p>';

const clearState = (context: Context<{ Variables: OidcVariables }>) =>
  deleteCookie(context, STATE_COOKIE, { path: "/auth", secure: isSecure(context.var.oidcCfg) });

export const login: Route = async (context) => {
  const { oidcCfg: cfg, oidcFlow: flow } = context.var;
  const start = await flow.start();
  if (!start) return context.html(LOGIN_UNAVAILABLE_PAGE, 502);

  await setSignedCookie(context, STATE_COOKIE, start.savedState, oidcOf(cfg).sessionSecret, {
    path: "/auth",
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecure(cfg),
    maxAge: STATE_TTL_S,
  });

  return context.redirect(start.location, 302);
};

export const callback: Route = async (context) => {
  const { oidcCfg: cfg, oidcFlow: flow } = context.var;
  const saved = parseSavedState(await getSignedCookie(context, oidcOf(cfg).sessionSecret, STATE_COOKIE));
  clearState(context);
  if (saved?.appChallenge) return appCallback(context, saved);
  const outcome = await flow.finish(saved, context.req.query("state"), new URL(context.req.url).search);
  if (outcome.kind === "failed") return context.json({ error: outcome.message }, 400);
  if (outcome.kind === "refused") return context.json({ error: outcome.message }, 403);

  await setSignedCookie(context, SESSION_COOKIE, outcome.session, oidcOf(cfg).sessionSecret, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecure(cfg),
    maxAge: flow.sessionTtlS,
  });

  return context.redirect("/", 302);
};

export const logout: Route = async (context) => {
  deleteCookie(context, SESSION_COOKIE, { path: "/", secure: isSecure(context.var.oidcCfg) });
  const endSession = await context.var.oidcFlow.endSessionUrl();

  return context.redirect(endSession ?? "/", 302);
};
