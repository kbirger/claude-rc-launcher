import * as client from "openid-client";
import { createHash, createPublicKey } from "node:crypto";
import type { Config } from "../config";
import { isObject } from "../shared/requests";
import { oidcOf } from "./oidc";
import type { AppTokens, OidcClient, RenewedTokens, User } from "./oidc";
import { refusalOf, safeEqual } from "./OidcLoginFlow";
import type { LoginStart, OidcLoginFlow, SavedLoginState } from "./OidcLoginFlow";
import { seal, unseal } from "./sealing";

/** Where the browser tab of an app login ends: the app's own link, with the sealed ticket. */
export const APP_LOGIN_LINK = "io.github.kbirger.clauderc:/login";

const TICKET_PURPOSE = "app ticket";
const TICKET_TTL_MS = 60_000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** How the callback of an app login ended: the app link to go to, or why not. */
export type AppCallbackOutcome =
  { kind: "failed"; message: string } | { kind: "refused"; message: string } | { kind: "ticket"; location: string };

/** What the app gets for a ticket or a renewal: its session (with the phone key) and the provider's refresh token. */
export interface AppGrant {
  session: string;
  refreshToken: string;
}

export type RedeemOutcome = { kind: "refused"; message: string } | { kind: "granted"; grant: AppGrant };

/** `unavailable` says that the provider gave no answer about the login, so the app keeps it and tries again. */
export type RenewOutcome = RedeemOutcome | { kind: "unavailable"; message: string };

const REFUSED = { kind: "refused", message: "renewal refused" } as const;
const UNAVAILABLE = { kind: "unavailable", message: "identity provider unavailable" } as const;

/** True when the provider says that the refresh token itself is no longer good. Any other error can pass. */
const isRefusedToken = (error: unknown): boolean =>
  error instanceof client.ResponseBodyError && error.error === "invalid_grant";

/** The reason of a failed renewal for the log. The error object itself can hold tokens, so it is never logged. */
function reasonOf(error: unknown): string {
  if (error instanceof client.ResponseBodyError) return `${error.error} ${error.error_description ?? ""}`.trim();
  return error instanceof Error ? error.message : "unknown error";
}

interface Ticket {
  user: User;
  refreshToken: string;
  challenge: string;
  exp: number;
}

function isTicket(value: unknown): value is Ticket {
  return (
    isObject(value) &&
    isObject(value.user) &&
    typeof value.refreshToken === "string" &&
    typeof value.challenge === "string" &&
    typeof value.exp === "number"
  );
}

const COORDINATES = ["x", "y"] as const;

/** The RFC 7638 thumbprint of a P-256 public key in JWK form, or undefined for anything else. */
export function thumbprintOf(jwk: unknown): string | undefined {
  if (!isObject(jwk) || jwk.kty !== "EC" || jwk.crv !== "P-256") return undefined;
  const [east, north] = COORDINATES.map((name) => jwk[name]);
  if (typeof east !== "string" || typeof north !== "string") return undefined;
  // RFC 7638: the required members in lexical order, with no white space.
  const canonical = `{"crv":"P-256","kty":"EC","x":${JSON.stringify(east)},"y":${JSON.stringify(north)}}`;

  try {
    createPublicKey({ key: JSON.parse(canonical) as JsonWebKey, format: "jwk" });
  } catch {
    return undefined;
  }

  return createHash("sha256").update(canonical).digest("base64url");
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/**
 * The login of the Android app (spec 2026-12-16, decisions 1 and 2). The hub runs the provider login in the app's
 * browser tab, seals the result into a ticket that only the app's PKCE verifier opens, and keeps nothing.
 */
export class AppLogin {
  constructor(
    private readonly cfg: Config,
    private readonly oidc: OidcClient,
    private readonly flow: OidcLoginFlow,
    private readonly now: () => number,
  ) {}

  /** Starts a login for the app. Undefined for a bad challenge or when the provider cannot be reached. */
  async start(challenge: string): Promise<LoginStart | "bad challenge" | undefined> {
    if (!CHALLENGE.test(challenge)) return "bad challenge";
    const state = client.randomState();
    const codeVerifier = client.randomPKCECodeVerifier();
    const redirectUri = this.flow.callbackUri;

    try {
      const location = await this.oidc.authorizationUrl({ redirectUri, state, codeVerifier, offline: true });
      return { location, savedState: JSON.stringify({ state, codeVerifier, appChallenge: challenge }) };
    } catch (caught) {
      console.error("OIDC discovery/authorization setup failed:", caught);
      return undefined;
    }
  }

  /** Finishes the provider login of an app and seals it into the ticket for the app link. */
  async finish(
    saved: SavedLoginState,
    givenState: string | undefined,
    callbackSearch: string,
  ): Promise<AppCallbackOutcome> {
    if (!givenState || !safeEqual(givenState, saved.state)) return { kind: "failed", message: "state mismatch" };
    const tokens = await this.exchange(saved, callbackSearch);
    if (!tokens) return { kind: "failed", message: "login failed" };
    const refusal = refusalOf(this.cfg, tokens.user);
    if (refusal) return refusal;

    const ticket: Ticket = {
      user: tokens.user,
      refreshToken: tokens.refreshToken,
      challenge: saved.appChallenge ?? "",
      exp: this.now() + TICKET_TTL_MS,
    };
    const sealed = seal(this.secret(), TICKET_PURPOSE, ticket);
    return { kind: "ticket", location: `${APP_LOGIN_LINK}?ticket=${sealed}` };
  }

  /** Trades a ticket, the verifier of its challenge and the phone's public key for the app's session. */
  redeem(ticketText: string, verifier: string, key: unknown): RedeemOutcome {
    const ticket = unseal(this.secret(), TICKET_PURPOSE, ticketText);
    if (!isTicket(ticket) || ticket.exp <= this.now()) return { kind: "refused", message: "invalid ticket" };
    if (challengeOf(verifier) !== ticket.challenge) return { kind: "refused", message: "invalid ticket" };
    const jkt = thumbprintOf(key);
    if (!jkt) return { kind: "refused", message: "invalid key" };
    return {
      kind: "granted",
      grant: { session: this.flow.sessionFor(ticket.user, { jkt }), refreshToken: ticket.refreshToken },
    };
  }

  /**
   * Renews the app's login: the provider's refresh grant, the same checks as a login, and a new session tied to the
   * same phone key. `jkt` comes from the app's last session, whose proof the caller has checked. A provider that sends
   * no new refresh token leaves the old one valid, so the app gets that one back.
   */
  async renew(jkt: string, refreshToken: string): Promise<RenewOutcome> {
    const tokens = await this.refresh(refreshToken);
    if ("kind" in tokens) return tokens;
    const refusal = refusalOf(this.cfg, tokens.user);
    if (refusal) return refusal;
    return {
      kind: "granted",
      grant: { session: this.flow.sessionFor(tokens.user, { jkt }), refreshToken: tokens.refreshToken ?? refreshToken },
    };
  }

  private async refresh(refreshToken: string): Promise<RenewedTokens | typeof REFUSED | typeof UNAVAILABLE> {
    if (!this.oidc.refresh || !refreshToken) return REFUSED;

    try {
      return await this.oidc.refresh(refreshToken);
    } catch (caught) {
      console.error(`The renewal of an app login failed: ${reasonOf(caught)}`);
      return isRefusedToken(caught) ? REFUSED : UNAVAILABLE;
    }
  }

  private async exchange(saved: SavedLoginState, callbackSearch: string): Promise<AppTokens | undefined> {
    if (!this.oidc.exchangeForApp) return undefined;
    const callbackUrl = new URL(this.flow.callbackUri);
    callbackUrl.search = callbackSearch;

    try {
      return await this.oidc.exchangeForApp({
        redirectUri: this.flow.callbackUri,
        callbackUrl,
        state: saved.state,
        codeVerifier: saved.codeVerifier,
      });
    } catch {
      return undefined;
    }
  }

  private secret(): string {
    return oidcOf(this.cfg).sessionSecret;
  }
}
