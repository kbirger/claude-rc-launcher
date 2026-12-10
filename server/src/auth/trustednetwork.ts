import type { Context, MiddlewareHandler } from "hono";
import type { GateRefusal, TrustedNetworkGate } from "./TrustedNetworkGate";
import { TRUSTED_NETWORK_USER } from "./TrustedNetworkGate";
import type { UserAuthStrategy } from "./user";

/** The browser API and the CLI API answer in JSON. */
const isApiPath = (path: string) => /^\/(api|cli)(\/|$)/.test(path);

/** A refusal: JSON for the APIs, a short text for a page. */
function refuse(context: Context, refusal: NonNullable<GateRefusal>): Response {
  const message = `refused: ${refusal.reason}. This hub runs without login (user_auth.mode = "trusted-network").`;
  return isApiPath(context.req.path) ? context.json({ error: message }, 403) : context.text(message, 403);
}

/** The login of `user_auth.mode = "trusted-network"`: a request that passes the gate acts as the one admin user. */
export function trustedNetworkUserAuth(gate: Pick<TrustedNetworkGate, "check">): UserAuthStrategy {
  const middleware: MiddlewareHandler = async (context, next) => {
    const refusal = gate.check(context);
    if (refusal) return refuse(context, refusal);
    context.set("user" as never, TRUSTED_NETWORK_USER as never);
    await next();
    return undefined;
  };

  return { middleware, noLogin: true };
}
