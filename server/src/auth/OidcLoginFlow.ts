import * as client from "openid-client";
import { timingSafeEqual } from "node:crypto";
import type { Config } from "../config";
import { isObject } from "../shared/requests";
import { oidcOf } from "./oidc";
import type { OidcClient } from "./oidc";
import { isAllowed } from "./user";
import type { User } from "./user";

const DEFAULT_SESSION_TTL_HOURS = 12;

/** What the hub keeps in the state cookie between the login redirect and the callback. */
export interface SavedLoginState {
  state: string;
  codeVerifier: string;
  /** Set for a login of the app: its PKCE challenge, which the hub binds the login ticket to. */
  appChallenge?: string;
}

/** How a login callback ended. `failed` maps to a 400 and `refused` to a 403. */
export type CallbackOutcome =
  { kind: "failed"; message: string } | { kind: "refused"; message: string } | { kind: "signedIn"; session: string };

export interface LoginStart {
  location: string;
  /** The value for the state cookie. */
  savedState: string;
}

/** Compares two texts in constant time. */
export function safeEqual(left: string, right: string): boolean {
  const ab = Buffer.from(left);
  const bb = Buffer.from(right);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Reads the state cookie. A missing or damaged cookie gives undefined. */
export function parseSavedState(raw: string | false | undefined): SavedLoginState | undefined {
  let saved: { state?: unknown; codeVerifier?: unknown; appChallenge?: unknown } = {};

  try {
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    if (isObject(parsed)) saved = parsed;
  } catch {
    /* treated as missing */
  }

  if (typeof saved.state !== "string" || typeof saved.codeVerifier !== "string") return undefined;
  const out: SavedLoginState = { state: saved.state, codeVerifier: saved.codeVerifier };
  if (typeof saved.appChallenge === "string") out.appChallenge = saved.appChallenge;
  return out;
}

/** Why a signed-in user may not sign in: not in `allowed_users`, or no role. Undefined when the user may. */
export function refusalOf(cfg: Config, user: User): Extract<CallbackOutcome, { kind: "refused" }> | undefined {
  if (!isAllowed(user, oidcOf(cfg).allowedUsers)) return { kind: "refused", message: "user is not allowed" };
  if (user.role === "none") return { kind: "refused", message: "access refused" };
  return undefined;
}

/** The login steps with the identity provider: start a login, finish it from the callback, and end the session. */
export class OidcLoginFlow {
  private readonly redirectUri: string;

  constructor(
    private readonly cfg: Config,
    private readonly oidc: OidcClient,
    private readonly now: () => number,
  ) {
    this.redirectUri = `${this.publicUrl()}/auth/callback`;
  }

  /** Lifetime of the session cookie in seconds. */
  get sessionTtlS(): number {
    return (oidcOf(this.cfg).sessionTtlHours ?? DEFAULT_SESSION_TTL_HOURS) * 60 * 60;
  }

  /** Builds the redirect to the identity provider. Returns undefined when the provider cannot be reached. */
  async start(): Promise<LoginStart | undefined> {
    const state = client.randomState();
    const codeVerifier = client.randomPKCECodeVerifier();

    try {
      const location = await this.oidc.authorizationUrl({ redirectUri: this.redirectUri, state, codeVerifier });
      return { location, savedState: JSON.stringify({ state, codeVerifier }) };
    } catch (caught) {
      console.error("OIDC discovery/authorization setup failed:", caught);
      return undefined;
    }
  }

  /** Finishes a login. `callbackSearch` is the query string of the callback request. */
  async finish(
    saved: SavedLoginState | undefined,
    givenState: string | undefined,
    callbackSearch: string,
  ): Promise<CallbackOutcome> {
    if (!saved) return { kind: "failed", message: "invalid login state" };
    if (!givenState || !safeEqual(givenState, saved.state)) return { kind: "failed", message: "state mismatch" };

    // Rebuild the callback URL from the configured public URL so it is correct behind a proxy.
    const callbackUrl = new URL(this.redirectUri);
    callbackUrl.search = callbackSearch;
    const user = await this.exchange(saved, callbackUrl);
    if (!user) return { kind: "failed", message: "login failed" };

    return refusalOf(this.cfg, user) ?? { kind: "signedIn", session: this.sessionFor(user) };
  }

  /**
   * The value of a session cookie for `user`. `jkt` ties it to a phone key (an app session). `ttlS` shortens it, for the
   * browser tab of an app step.
   */
  sessionFor(user: User, options: { jkt?: string; ttlS?: number } = {}): string {
    const { jkt, ttlS = this.sessionTtlS } = options;
    return JSON.stringify({ user, exp: this.now() + ttlS * 1000, ...(jkt ? { jkt } : {}) });
  }

  /** The address of the hub's login callback. */
  get callbackUri(): string {
    return this.redirectUri;
  }

  /**
   * The URL that ends the identity provider session, when the provider offers an end-session endpoint.
   * Clearing the hub cookie is not enough: the identity provider session stays alive, so the next page load
   * signs the user straight back in.
   */
  async endSessionUrl(): Promise<string | undefined> {
    if (!this.oidc.endSessionUrl) return undefined;

    try {
      return await this.oidc.endSessionUrl({ postLogoutRedirectUri: `${this.publicUrl()}/` });
    } catch (caught) {
      console.error("OIDC end-session unavailable, cleared the local session only:", caught);
      return undefined;
    }
  }

  private async exchange(saved: SavedLoginState, callbackUrl: URL): Promise<User | undefined> {
    try {
      return await this.oidc.exchange({
        redirectUri: this.redirectUri,
        callbackUrl,
        state: saved.state,
        codeVerifier: saved.codeVerifier,
      });
    } catch {
      return undefined;
    }
  }

  private publicUrl(): string {
    return this.cfg.publicUrl.replace(/\/+$/, "");
  }
}
