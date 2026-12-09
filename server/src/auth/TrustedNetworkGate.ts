import type { Context } from "hono";
import type { TrustedNetworkUserAuth } from "../config";
import { cidrContains } from "../shared/ipnet";
import type { PeerResolver } from "./proxy";
import type { User } from "./user";

/**
 * Headers that a proxy or a tunnel adds. With one of them, the TCP peer is the proxy and not the person, so the address
 * proves nothing: a local nginx, `cloudflared`, ngrok or Tailscale Funnel would make the internet look like loopback.
 */
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "via",
  "cf-connecting-ip",
  "tailscale-funnel-request",
];

const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];

/** The one user of a hub without login. It acts as `admin`. */
export const TRUSTED_NETWORK_USER: User = {
  sub: "trusted-network",
  name: "Trusted network",
  username: "trusted-network",
  role: "admin",
};

/** Why the gate refused a request. The text names what to change, never a header value. */
export type GateRefusal = { reason: string } | undefined;

/**
 * The checks of `user_auth.mode = "trusted-network"`, in this order: no forwarding header, a trusted TCP peer, and a
 * `Host` that names this hub. The last check stops DNS rebinding, where a web page reaches the hub under its own name.
 */
export class TrustedNetworkGate {
  private readonly hosts: Set<string>;

  constructor(
    private readonly settings: Pick<TrustedNetworkUserAuth, "trustedPeers">,
    site: { publicUrl: string; port: number },
    private readonly peer: PeerResolver,
  ) {
    this.hosts = new Set([
      new URL(site.publicUrl).host.toLowerCase(),
      ...LOOPBACK_NAMES.map((name) => `${name}:${site.port}`),
    ]);
  }

  /** The refusal of this request, or `undefined` when it may pass. */
  check(context: Context): GateRefusal {
    const forwarded = FORWARDING_HEADERS.find((name) => context.req.header(name) !== undefined);
    if (forwarded) return { reason: `the request came through a proxy (${forwarded} header)` };
    const address = this.peer(context);
    if (address === undefined || !cidrContains(this.settings.trustedPeers, address))
      return { reason: `the address ${address ?? "of the caller"} is not in user_auth.trusted_peers` };
    const host = (context.req.header("host") ?? "").toLowerCase();
    if (!this.hosts.has(host)) return { reason: "the Host header does not name this hub (use public_url)" };
    return undefined;
  }
}
