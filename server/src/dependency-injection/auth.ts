import type { MiddlewareHandler } from "hono";
import type { CliDeps } from "../app";
import { oidcUserAuth } from "../auth/api/oidc";
import { AppLogin } from "../auth/AppLogin";
import { AppProof } from "../auth/AppProof";
import { AppSessionAuth } from "../auth/AppSessionAuth";
import { BrowserStep } from "../auth/BrowserStep";
import { cliBearerAuth } from "../auth/cli";
import { createJwtVerifier, remoteKeys } from "../auth/jwt";
import { createOidcClient } from "../auth/oidc";
import type { OidcClient } from "../auth/oidc";
import { OidcLoginFlow } from "../auth/OidcLoginFlow";
import { proxyJwtUserAuth, socketPeer } from "../auth/proxy";
import { trustedNetworkUserAuth } from "../auth/trustednetwork";
import { TrustedNetworkGate } from "../auth/TrustedNetworkGate";
import type { UserAuthStrategy } from "../auth/user";
import type { Config, HostConfig, ProxyJwtUserAuth } from "../config/parse";
import type { HostClient } from "../hosts/client";
import { rolesFrom } from "../roles";
import type { HubDeps } from "./hub";
import { replaced } from "./replace";

/** The OIDC login of the web page and of the Android app: the flows and their routes. `now` is for tests. */
export function oidcLogin(cfg: Config, oidc: OidcClient, now: () => number = Date.now): UserAuthStrategy {
  const flow = new OidcLoginFlow(cfg, oidc, now);
  const appLogin = new AppLogin(cfg, oidc, flow, now);
  const appSessions = new AppSessionAuth(cfg, new AppProof(now), now);
  const browserSteps = new BrowserStep(cfg, flow, now);
  return oidcUserAuth({ cfg, flow, appLogin, appSessions, browserSteps, now });
}

function proxyJwtLogin(settings: ProxyJwtUserAuth, deps: HubDeps): UserAuthStrategy {
  const { jwksUrl, issuer, audience } = settings;
  const verify = deps.verify ?? createJwtVerifier({ keys: remoteKeys(jwksUrl), issuer, audience });
  return proxyJwtUserAuth({ settings, verify, ...(deps.peer ? { peer: deps.peer } : {}) });
}

export function buildUserAuth(cfg: Config, deps: HubDeps): UserAuthStrategy {
  const ua = cfg.userAuth;
  if (!ua) throw new Error("hub configuration has no user_auth");
  if (ua.mode === "oidc") return oidcLogin(cfg, deps.oidc ?? createOidcClient(cfg));
  if (ua.mode === "proxy-jwt") return proxyJwtLogin(ua, deps);
  return trustedNetworkUserAuth(new TrustedNetworkGate(ua, cfg, deps.peer ?? socketPeer));
}

/** What the command-line client login needs, besides the configuration. */
export interface AuthDeps {
  cfg: Config;
  deps: HubDeps;
  /** The public part of the hub key. A hub without a key has no CLI API. */
  hubKey: { publicKey: string } | undefined;
  makeClient: (hostConfig: HostConfig) => HostClient;
}

/** `trusted-network`: the CLI passes the same gate as the browser, and logs in to nothing. */
function trustedNetworkCli(userAuth: UserAuthStrategy, { hubKey, makeClient }: AuthDeps): CliDeps | undefined {
  if (!hubKey) return undefined;
  return { trustedNetwork: true, auth: userAuth.middleware, makeClient, enrollment: { hubKeys: [hubKey.publicKey] } };
}

function buildCliDeps(userAuth: UserAuthStrategy, authDeps: AuthDeps): CliDeps | undefined {
  if (authDeps.cfg.userAuth?.mode === "trusted-network") return trustedNetworkCli(userAuth, authDeps);
  return withAppSessions(oidcCli(authDeps), userAuth, authDeps);
}

/**
 * The CLI API also takes the sessions of the Android app (a call with an app proof). A hub with no CLI client still
 * gets the CLI API for the app, with the hub's own login.
 */
function withAppSessions(
  cli: CliDeps | undefined,
  { appSessions, browserSteps }: UserAuthStrategy,
  { hubKey, makeClient }: AuthDeps,
): CliDeps | undefined {
  if (!appSessions || !hubKey) return cli;
  const appAuth = appSessions.middleware();
  const steps = browserSteps ? { browserSteps } : {};
  if (!cli) return { hubLogin: true, auth: appAuth, makeClient, enrollment: { hubKeys: [hubKey.publicKey] }, ...steps };
  const cliAuth = cli.auth;
  const auth: MiddlewareHandler = (context, next) =>
    AppSessionAuth.isAppCall(context) ? appAuth(context, next) : cliAuth(context, next);
  return { ...cli, auth, ...steps, ...("issuer" in cli ? { appLogin: true as const } : {}) };
}

/** `[cli_auth.oidc]`: the CLI sends an ID token of its public client. */
function oidcCli({ cfg, deps, hubKey, makeClient }: AuthDeps): CliDeps | undefined {
  const cliAuthSettings = cfg.cliAuth;
  if (!cliAuthSettings || !hubKey) return undefined;
  const verify =
    deps.cliVerify ??
    createJwtVerifier({
      keys: remoteKeys(cliAuthSettings.jwksUrl),
      issuer: cliAuthSettings.issuer,
      audience: cliAuthSettings.clientId,
    });

  return {
    issuer: cliAuthSettings.issuer,
    clientId: cliAuthSettings.clientId,
    ...(rolesFrom(cfg.userAuth).scope ? { roleScope: rolesFrom(cfg.userAuth).scope } : {}),
    auth: cliBearerAuth({
      verify,
      roles: rolesFrom(cfg.userAuth),
      ...(cfg.userAuth?.allowedUsers ? { allowedUsers: cfg.userAuth.allowedUsers } : {}),
    }),
    makeClient,
    enrollment: { hubKeys: [hubKey.publicKey] },
  };
}

export interface AuthParts {
  userAuth: UserAuthStrategy;
  cli: CliDeps | undefined;
}

export function authParts(deps: AuthDeps, replace: Partial<AuthParts> = {}): AuthParts {
  const userAuth = replaced(replace, "userAuth", () => buildUserAuth(deps.cfg, deps.deps));
  return { userAuth, cli: replaced(replace, "cli", () => buildCliDeps(userAuth, deps)) };
}
