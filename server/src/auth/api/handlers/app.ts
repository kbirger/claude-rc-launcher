import type { Context, Handler } from "hono";
import { setCookie, setSignedCookie } from "hono/cookie";
import { serializeSigned } from "hono/utils/cookie";
import type { AppGrant, RenewOutcome } from "../../AppLogin";
import { APP_STEP_COOKIE, STEP_SESSION_TTL_S } from "../../BrowserStep";
import { isSecure, oidcOf, SESSION_COOKIE } from "../../oidc";
import type { SavedLoginState } from "../../OidcLoginFlow";
import type { OidcVariables } from "./oidc";
import { STATE_COOKIE, STATE_TTL_S } from "./state";

type Route = Handler<{ Variables: OidcVariables }>;
type RouteContext = Context<{ Variables: OidcVariables }>;

const str = (value: unknown) => (typeof value === "string" ? value : "");

/** `GET /auth/app/start?challenge=`: the first step of an app login, in the app's browser tab. */
export const appStart: Route = async (context) => {
  const { oidcCfg: cfg, appLogin } = context.var;
  if (!appLogin) return context.json({ error: "not found" }, 404);
  const start = await appLogin.start(context.req.query("challenge") ?? "");
  if (start === "bad challenge") return context.json({ error: "bad challenge" }, 400);
  if (!start) return context.json({ error: "identity provider unavailable" }, 502);

  await setSignedCookie(context, STATE_COOKIE, start.savedState, oidcOf(cfg).sessionSecret, {
    path: "/auth",
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecure(cfg),
    maxAge: STATE_TTL_S,
  });
  return context.redirect(start.location, 302);
};

/** The callback of an app login: on to the app's link with the sealed ticket. */
export async function appCallback(context: RouteContext, saved: SavedLoginState): Promise<Response> {
  const { appLogin } = context.var;
  if (!appLogin) return context.json({ error: "not found" }, 404);
  const outcome = await appLogin.finish(saved, context.req.query("state"), new URL(context.req.url).search);
  if (outcome.kind === "failed") return context.json({ error: outcome.message }, 400);
  if (outcome.kind === "refused") return context.json({ error: outcome.message }, 403);
  return context.redirect(outcome.location, 302);
}

/** The session cookie of a grant, finished as a browser would get it, and the refresh token. */
export async function grantBody(context: RouteContext, grant: AppGrant) {
  const { oidcCfg: cfg, oidcFlow: flow } = context.var;
  const line = await serializeSigned(SESSION_COOKIE, grant.session, oidcOf(cfg).sessionSecret);
  const value = line.slice(SESSION_COOKIE.length + 1).split(";")[0];
  const cookie = { name: SESSION_COOKIE, value, secure: isSecure(cfg), maxAge: flow.sessionTtlS };
  return { cookie, refreshToken: grant.refreshToken };
}

/** `POST /auth/app/redeem {ticket, verifier, key}`: the app's session for a ticket. */
export const appRedeem: Route = async (context) => {
  const { appLogin } = context.var;
  if (!appLogin) return context.json({ error: "not found" }, 404);
  const body: Record<string, unknown> = await context.req.json<Record<string, unknown>>().catch(() => ({}));
  const outcome = appLogin.redeem(str(body.ticket), str(body.verifier), body.key);
  if (outcome.kind === "refused") return context.json({ error: outcome.message }, 401);
  return context.json(await grantBody(context, outcome.grant));
};

/** The renewal of a request: the app's last session with its proof, then the provider's refresh grant. */
async function renewal(context: RouteContext): Promise<RenewOutcome> {
  const { appLogin, appSessions } = context.var;
  const session = await appSessions?.verify(context, true);
  if (!appLogin || !session?.jkt) return { kind: "refused", message: "unauthenticated" };
  const body: Record<string, unknown> = await context.req.json<Record<string, unknown>>().catch(() => ({}));
  return appLogin.renew(session.jkt, str(body.refreshToken));
}

/** `POST /auth/app/renew {refreshToken}` with the app's last session and a proof of its phone key. */
export const appRenew: Route = async (context) => {
  const outcome = await renewal(context);
  // Not 401: the app drops its login on a 401, and an outage of the provider must not log the phone out.
  if (outcome.kind === "unavailable") return context.json({ error: outcome.message }, 502);
  if (outcome.kind === "refused") return context.json({ error: outcome.message }, 401);
  return context.json(await grantBody(context, outcome.grant));
};

/** `GET /auth/step?t=`: logs the browser tab of an app step in for a few minutes and opens the step's page. */
export const appStep: Route = async (context) => {
  const { oidcCfg: cfg, browserSteps } = context.var;
  const opened = browserSteps?.open(context.req.query("t") ?? "");
  if (!opened) return context.json({ error: "invalid or late link" }, 400);
  context.header("Cache-Control", "no-store");
  context.header("Referrer-Policy", "no-referrer");
  const options = { path: "/", sameSite: "Lax", secure: isSecure(cfg), maxAge: STEP_SESSION_TTL_S } as const;
  await setSignedCookie(context, SESSION_COOKIE, opened.session, oidcOf(cfg).sessionSecret, {
    ...options,
    httpOnly: true,
  });
  // Not HttpOnly: the web page reads it to send the tab back to the app when its step ends.
  setCookie(context, APP_STEP_COOKIE, opened.id, options);
  return context.redirect(opened.path, 302);
};
