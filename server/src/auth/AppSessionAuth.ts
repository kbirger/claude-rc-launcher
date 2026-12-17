import type { Context, MiddlewareHandler } from "hono";
import { parseSigned } from "hono/utils/cookie";
import type { Config } from "../config";
import { APP_PROOF_HEADER } from "./AppProof";
import type { AppProof } from "./AppProof";
import { oidcOf, parseSessionValue, SESSION_COOKIE } from "./oidc";
import type { SessionValue } from "./oidc";
import { isAllowed } from "./user";

const BEARER = /^Bearer (\S+)$/;

/**
 * The session of the Android app as a bearer (spec 2026-12-16, decision 2): the same signed value as the browser's
 * session cookie, but only one that names a phone key (`jkt`), and only with a proof signed by that key. A browser
 * cookie, which names no key, is never accepted here.
 */
export class AppSessionAuth {
  constructor(
    private readonly cfg: Config,
    private readonly proof: Pick<AppProof, "check">,
    private readonly now: () => number,
  ) {}

  /** True when the request carries an app proof, so that it is meant for this check and not the CLI's. */
  static isAppCall(context: Context): boolean {
    return Boolean(context.req.header(APP_PROOF_HEADER));
  }

  /** The app session of the request, with its proof checked. `allowEnded` lets a renewal read an ended session. */
  async verify(context: Context, allowEnded = false): Promise<SessionValue | undefined> {
    const raw = await this.signedBearer(context);
    if (raw === undefined) return undefined;
    const session = parseSessionValue(raw, this.now, allowEnded);
    if (!session?.jkt) return undefined;
    const target = { method: context.req.method, url: this.publicUrl() + context.req.path };
    return (await this.proof.check(context.req.header(APP_PROOF_HEADER), session.jkt, target)) ? session : undefined;
  }

  /** Lets a request in with a live app session of an allowed user. */
  middleware(): MiddlewareHandler {
    return async (context, next) => {
      const session = await this.verify(context);
      if (!session) return context.json({ error: "unauthenticated" }, 401);
      if (!isAllowed(session.user, oidcOf(this.cfg).allowedUsers))
        return context.json({ error: "user is not allowed" }, 403);
      if (session.user.role === "none") return context.json({ error: "access refused" }, 403);
      context.set("user", session.user);
      await next();
      return undefined;
    };
  }

  /** The bearer value of the request, when it carries the hub's signature. */
  private async signedBearer(context: Context): Promise<string | undefined> {
    const match = BEARER.exec(context.req.header("authorization") ?? "");
    if (!match) return undefined;
    const signed = await parseSigned(`${SESSION_COOKIE}=${match[1]}`, oidcOf(this.cfg).sessionSecret, SESSION_COOKIE);
    const raw = signed[SESSION_COOKIE];
    return typeof raw === "string" ? raw : undefined;
  }

  private publicUrl(): string {
    return this.cfg.publicUrl.replace(/\/+$/, "");
  }
}
