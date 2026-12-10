import { getConnInfo } from "@hono/bun";
import type { Context } from "hono";
import type { ProxyJwtUserAuth } from "../config";
import { cidrContains } from "../shared/ipnet";
import type { JwtVerifier } from "./jwt";
import { admitClaims } from "./user";
import type { UserAuthStrategy } from "./user";

export type PeerResolver = (context: Context) => string | undefined;

/** The address of the TCP peer. Headers are never read. */
export const socketPeer: PeerResolver = (context) => {
  try {
    return getConnInfo(context).remote.address;
  } catch {
    return undefined;
  }
};

/** An empty list trusts every peer, and the peer is then not read. Otherwise an unknown address is not trusted. */
function peerTrusted(context: Context, trustedPeers: string[], peer: PeerResolver): boolean {
  if (trustedPeers.length === 0) return true;
  const peerAddress = peer(context);
  return peerAddress !== undefined && cidrContains(trustedPeers, peerAddress);
}

export function proxyJwtUserAuth(options: {
  settings: ProxyJwtUserAuth;
  verify: JwtVerifier;
  peer?: PeerResolver;
}): UserAuthStrategy {
  const { settings, verify } = options;
  const peer = options.peer ?? socketPeer;
  return {
    ...(settings.logoutUrl ? { logoutUrl: settings.logoutUrl } : {}),
    middleware: async (context, next) => {
      if (!peerTrusted(context, settings.trustedPeers, peer)) return context.json({ error: "forbidden" }, 403);

      const token = context.req.header(settings.header);
      if (!token) return context.json({ error: "unauthenticated" }, 401);
      let claims;

      try {
        claims = await verify(token);
      } catch {
        return context.json({ error: "unauthenticated" }, 401);
      }

      const user = admitClaims(context, claims, settings);
      if (user instanceof Response) return user;
      context.set("user" as never, user as never);
      await next();
      return undefined;
    },
  };
}
