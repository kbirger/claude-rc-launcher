# Trusted network quick start

Date: 2026-12-09. Status: design. Decision 1 approved by the owner on 2026-12-09. Built on branch `claude/project-thread-teqo1u`.

## Intent

Today a person who wants to try the launcher needs an OIDC provider and a reverse proxy with TLS before the first page loads. Most people who arrive from a post or a link stop there. The goal is a mode that one person can run on one machine, and reach from a phone, with no identity provider and no proxy, without opening a root shell to the internet.

The multi-host design (`2026-11-06-multi-host-design.md`) listed "any unauthenticated mode" as a non-goal. This design reverses that for one narrow mode, with the checks below.

## What existed

These paths already work without an IdP. None of them lets a browser in.

- A node accepts `Bearer <shared secret>` from the hub (`[[node_auth.secret]]`, `auth/node.ts`).
- An `http://` OIDC issuer is accepted on a loopback address, and anywhere with `allow_insecure` (`config/checkurl.ts`).
- `--local` sets `public_url` to `http://localhost:<port>` for a run from a checkout.

## Decisions

1. **No login, trusted addresses only (approved).** `user_auth.mode = "trusted-network"`. Nobody logs in. A request that passes the gate acts as the one user `trusted-network` with the role `admin`. The other option was a random access token with a cookie. The owner chose the network mode.
2. **The default peers are this machine and Tailscale.** `trusted_peers` defaults to `127.0.0.0/8`, `::1`, `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. A LAN is trusted only when it is named.
3. **Only non-public ranges.** Every entry of `trusted_peers` must lie inside loopback, RFC 1918, `100.64.0.0/10` or `fc00::/7`. Any other entry, `0.0.0.0/0` included, stops the start. The check is `netWithin` in `shared/ipnet.ts`.
4. **No proxy.** A request with a forwarding header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `Via`, `CF-Connecting-IP`, `Tailscale-Funnel-Request`) is refused. Behind a proxy the TCP peer is the proxy, usually loopback, so the address proves nothing. This blocks a local nginx, cloudflared, ngrok and Tailscale Funnel. It also blocks Tailscale Serve, which is the price: Serve adds `X-Forwarded-For`.
5. **The Host must name the hub.** The `Host` header must be the host of `public_url`, or a loopback name with the configured port. This stops DNS rebinding, where a web page reaches a loopback service under its own name. The CSRF origin check of the API stays on.
6. **The peer comes from the socket.** The hub never reads an address from a header (`socketPeer` in `auth/proxy.ts`).
7. **The login keys are refused.** `allowed_users`, the role keys, the session keys, `[user_auth.oidc]` and `[user_auth.proxy_jwt]` are errors in this mode, so a reader of the file cannot think that they apply.
8. **No Log out.** `GET /api/me` adds `noLogin: true`. The web page hides Log out (`logoutUrlOf` in `web/src/lib/features/auth/api.ts`).
9. **The installer writes it.** `install-binary.sh --service --trusted-network [--public-url <url>]` writes `deploy/config.trusted-network.example.toml`. `public_url` is `--public-url`, else `http://<tailscale ip -4>:8080`, else `http://localhost:8080`. The service starts without a secret.
10. **The start says so.** The hub logs a warning at the start with the trusted peers and the address to open.
11. **The CLI passes the same gate (owner asked 2026-12-10).** `/cli/api` uses the same gate instance as the browser, and `GET /cli/config` answers `{"login": "trusted-network"}`. `[cli_auth.oidc]` is an error in this mode. `claude-rc login` reads `/cli/config` first: for such a hub it calls `/cli/api/me` once to show a refusal now, then saves `{hub, login: "trusted-network"}`. The client sends no `Authorization` header and never renews. A 401 later means that the hub has a login now, so the CLI says to log in again. A plain `http://` hub address is accepted, because no secret travels. An older CLI that meets such a hub reports an unexpected answer of `/cli/config`.

## Non-goals

- Push notifications and sudo approval in this mode. Push needs https, and sudo approval needs authentik.
- Tailscale identity headers (`Tailscale-User-Login`) as a login. They can be forged by any local program.

## Code

- `config/parse.ts`: `TrustedNetworkUserAuth` and the union `UserAuthSettings`.
- `config/userauth.ts`: `parseTrustedNetworkMode`, `NON_PUBLIC_RANGES`, `DEFAULT_TRUSTED_NETWORK`.
- `auth/TrustedNetworkGate.ts`: the three checks, in the order above. `auth/trustednetwork.ts`: the `UserAuthStrategy`.
- `dependency-injection/auth.ts`: `buildUserAuth` builds the gate, and `trustedNetworkCli` gives its middleware to the CLI API. `dependency-injection/hub.ts`: the start warning. `auth/api/handlers/cli.ts`: the `CliLogin` union of `/cli/config`.
- CLI: `NetworkCredentials` in `cli/src/creds.ts`, `trustedNetworkLogin` in `cli/src/networklogin.ts`, the login and logout in `cli/src/signin.ts`, and no token in `cli/src/hub.ts`.
- Tests: `server/test/auth/TrustedNetworkGate.test.ts`, `server/test/auth/trustednetwork.test.ts`, `server/test/config/parse.sections.test.ts`, `server/test/shared/ipnet.test.ts`, `server/test/install.test.ts`, `server/test/dependency-injection/hub.test.ts`, `web/src/lib/features/auth/api.test.ts`, `web/src/lib/shell/AppSidebar.test.ts`.
