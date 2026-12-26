# Authentication

The hub has no user database and no passwords. An identity provider (IdP) proves who a person is. The hub then decides what that person can do, from one role claim in the token. The one mode without login is the trusted network quick start, and it admits only trusted addresses. Only `GET /healthz` and `GET /cli/config` are open to everyone.

You choose one of three modes for the browser in `user_auth.mode`:

| Mode | Who logs the user in | Use it for |
|---|---|---|
| `oidc` | The hub, through OpenID Connect (OIDC) with your IdP. | This is the main mode. Your IdP must speak OIDC. |
| `proxy-jwt` | A reverse proxy in front of the hub (forward auth). The proxy sends a signed JWT (JSON Web Token) to the hub. | A proxy already protects your services and can send a signed JWT. |
| `trusted-network` | Nobody. A request that comes straight from a trusted address acts as `admin`. | A quick start for one person, on one machine or a private Tailscale network, without an IdP. Read [Trusted network](#trusted-network). |

The command-line client always uses OIDC, with its own public client. You can add CLI login to both modes. Read [CLI login](#cli-login).

The design, with diagrams, is in [Authentication and authorization architecture](auth-architecture.md).

## OIDC login

In `oidc` mode the hub is an OIDC relying party (a client that asks the IdP to log the user in). The flow is the authorization code flow with PKCE (a one-time secret that ties the code to this login).

1. The browser opens the hub. The hub sends it to the IdP.
2. The user signs in at the IdP.
3. The IdP sends the browser back to `public_url/auth/callback` with a code.
4. The hub exchanges the code for tokens at the token endpoint. It reads the claims of the ID token.
5. The hub sets a signed session cookie. The cookie is valid for `user_auth.session_ttl_hours` (12 hours by default).

The hub asks for the scopes `openid`, `email` and `profile`. If `user_auth.role_scope` is not empty, the hub also asks for that scope (`clauderc` by default).

### Requirements for any OIDC provider

The hub works with any OIDC provider that meets these requirements. Only authentik is tested.

For the web login (a confidential client):

1. The issuer URL must be `https`. The hub finds the endpoints through discovery (`<issuer>/.well-known/openid-configuration`). An `http://` issuer works only on a loopback address, or with `user_auth.oidc.allow_insecure = true`. Do not use that option in production, because the hub does not check the signature of the ID token from the token endpoint. It relies on TLS.
2. The client is a confidential client with a client secret. The client authenticates at the token endpoint with that secret.
3. The redirect URI is exactly `<public_url>/auth/callback`, for example `https://rc.example.com/auth/callback`.
4. The provider supports the authorization code flow with PKCE (S256).
5. The provider allows the scopes `openid`, `email` and `profile`. It also allows the role scope, if you set one.
6. The ID token has a `sub` claim. The hub reads the display name from `name`, then `preferred_username`, then `email`.
7. The ID token carries the role claim. The hub reads the role from the ID token, not from the userinfo endpoint. Read [Roles](#roles).
8. If the provider supports logout, the hub uses the `end_session_endpoint` from discovery.

Put the client secret in a file with mode 600, and name the file in `client_secret_file`:

```toml
public_url = "https://rc.example.com"

[user_auth]
mode = "oidc"
session_secret_file = "session.secret"      # openssl rand -hex 32
# default_role = "read"
# role_claim = "clauderc_role"
# role_scope = "clauderc"

[user_auth.oidc]
issuer = "https://idp.example.com/realms/home"
client_id = "claude-rc-launcher"
client_secret_file = "oidc-client.secret"
```

The full list of keys is in [Configuration](configuration.md#the-configuration-file).

### Who can sign in

The IdP decides who can sign in. Bind the application in the IdP to the intended users or groups. The role claim then decides what each person can do.

If your IdP cannot limit who signs in to one application, set `user_auth.allowed_users` to a list of usernames or email addresses. The hub checks it on every request. An email that the IdP marks with `email_verified: false` never matches, so that user must match by username.

### Phone app login

The Android phone app logs in through the hub, with the web login's client. It needs no client of its own, and the provider needs no redirect for the app. The design is in `docs/superpowers/specs/2026-12-16-app-shell-design.md`.

1. The app makes a key in the phone's Keystore and a one-time secret. It opens `public_url/auth/app/start?challenge=<hash of the secret>` in a browser tab.
2. The hub runs the normal login in that tab, and asks also for the scope `offline_access`.
3. At `/auth/callback` the hub seals the user and the provider's refresh token into a ticket that is valid for 60 seconds. It sends the tab to the app link `io.github.kbirger.clauderc:/login?ticket=...`.
4. The app sends the ticket, its secret and the public part of its key to `POST /auth/app/redeem`. The hub gives back a session (the same signed value as the browser cookie, valid for `user_auth.session_ttl_hours`) and the refresh token. The session holds the thumbprint of the phone key.
5. The app puts the session in its web view as the cookie. On `/cli/api` it sends the session as a bearer token, with an `App-Proof` header: a short JWT that the phone key signs for each request. A copied session without the phone key does not work there.
6. Before the session ends, the app calls `POST /auth/app/renew` with its last session, a proof and the refresh token. The hub uses the refresh token at the provider, checks the user again, and gives back a new session and the refresh token to use next. If the provider sends no new refresh token, the app keeps the old one.

The hub stores nothing for the app. The provider decides how long a login lasts and can revoke it, as with the CLI. If the answer to a renewal is lost on the way, the provider may already have spent the old refresh token, and the app asks the user to log in again.

If the provider refuses the refresh token, the hub answers 401 and the app asks the user to log in again. If the hub cannot reach the provider, or the provider answers with another error, the hub answers 502. The app then keeps its login and can try again. The hub writes the reason of a failed renewal to its log.

Steps that need a passkey (such as the vault passkey or a sudo approval in authentik) do not run in the web view. The app asks `POST /cli/api/browser-step` for a link, valid for 60 seconds, and opens it in a browser tab. The link logs the tab in for 15 minutes and opens the page of the step. When the step ends, the tab goes back to the app. Only an admin can ask for such a link.

For the phone app, the web login's provider must:

- allow the scope `offline_access`;
- allow the grant type "Refresh Token" as well as "Authorization Code".

`claude-rc-launcher authentik setup` adds both to the web provider and to the CLI provider: the `offline_access` mapping, and the grant types "Authorization Code" and "Refresh Token" when the provider lacks them. It never removes a grant type. Run it again on an existing install to add them.

The setup also sets "Refresh Token threshold" to `days=7` on a new provider, and on an existing one that still has `hours=1`, which the web form of authentik fills in. It leaves any other value. With this value, authentik gives a new refresh token when the old one has less than 7 days left, so a phone or a CLI that you use every week stays logged in. With `hours=1`, the login ends with its first refresh token, unless a renewal falls in the last hour. With `seconds=0`, every renewal gives a new token, and one lost answer can end the login. If you set up authentik by hand, set the value yourself.

The app does not work in `proxy-jwt` mode, and `GET /cli/config` answers `appLogin: true` in its `approver` part only when the hub can log the app in.

## Roles

A person has one of three roles. The identity provider sets the role through one claim in the login token. The hub
enforces the role on every route of the web page and of the CLI. A node never sees a user token. It trusts the hub,
and the hub signs each request with the user and the role that it acts for. The node writes both to its audit log.

| Role | Can do |
|---|---|
| `read` | See instances, logs, files, the event stream, and update status. Also register a device for notifications |
| `write` | Everything in `read`. Also create, stop, pause, resume and restart instances, change their settings, make folders, clone repositories, list GitHub repositories, change permission rules, start a session in the background, stop a session, rename a node, and list SSH status, targets and grants |
| `admin` | Everything in `write`. Also register and remove nodes, run updates, start a GitHub login on a host, start an instance or a folder as another user or as root, and manage SSH delegation |

SSH delegation uses two levels. A `write` user can list the status, the targets and the grants. Only an `admin` can set it up, add or change a target, unlock a key, and approve, deny or revoke a grant. Read [SSH delegation](ssh-delegation.md).

A claim value of `none` refuses the person with 403. A value that is not a role name gives `read`. If the claim is a
list, the hub uses the highest role in it. A request that names a `user` other than the default `service_user` of
the node needs `admin`. Which accounts that may be is the node's choice: its `instance.allowed_run_as`, and the
person's run-as list when `user_auth.run_as_claim` is set. `authentik-setup` puts that claim, `clauderc_run_as`, into
the same scope mapping as the role. It merges the `clauderc_run_as` attribute of the user and of each group: one
account name or a list. Read [Run-as policy](configuration.md#run-as-policy). A hub route that has no policy entry needs `admin`, and a test fails for a new route
that has none.

An existing browser session has no role. It acts as `read` until the person signs in again. After an upgrade,
make sure that your own user has the role `admin` **before** you start the new hub. Otherwise you are a reader and
you cannot give yourself the role from the web page.

The claim is the authority. `user_auth.allowed_users` stays as an optional second check. If you set it, both checks
must pass. The list exists for a provider that cannot limit which people can sign in to one application. With
authentik, bind the application to the intended users or groups, and leave the list unset.

### Role claim for other providers

The hub needs an OIDC provider with an https issuer, with the authorization code flow and PKCE. It also needs a way to
add one claim to the ID token. Set `role_claim` to the claim name. Set `role_scope` to the scope that makes the provider
send it, or to an empty string. Use `role_map` when the values of the claim are group names. For the CLI, the provider
needs a public client with a loopback redirect on `127.0.0.1` (any port) and refresh tokens.

To make a role claim in a provider other than authentik, use the feature that adds a custom claim to the ID token. For example, Keycloak has protocol mappers and client scopes, and Zitadel has actions. Two common ways work:

- Put a user attribute or a group attribute with the value `read`, `write`, `admin` or `none` into the claim `clauderc_role`.
- Put the group names of the user into the claim, and turn them into roles with `role_map`:

```toml
[user_auth]
role_claim = "groups"
role_scope = ""          # the provider sends the groups claim without an extra scope

[user_auth.role_map]
"rc-admins" = "admin"
"rc-writers" = "write"
"rc-readers" = "read"
```

## CLI login

### Enable CLI login on the hub

CLI login is off until you add a `[cli_auth.oidc]` table to the hub's `config.toml`. It needs a public OIDC
client (a client without a secret, protected by PKCE) in your identity provider.

```toml
[cli_auth.oidc]
issuer = "https://auth.example.com/application/o/claude-rc-cli/"
client_id = "..."
jwks_url = "https://auth.example.com/application/o/claude-rc-cli/jwks/"
```

The hub accepts an ID token of that client on `/cli/api`, and only there. Cookies and proxy headers do not work
on `/cli/api`, and a CLI token does not work on `/api`. `user_auth.allowed_users` applies to CLI logins. The
hub does not store any CLI session. The identity provider decides how long a token lives and can revoke a login.

In Authentik, create an OAuth2/OpenID provider for the CLI. Set the client type to **Public**. Add a redirect
URI in regular expression mode: `^http://127\.0\.0\.1:\d+/callback$`. The phone app does not use this provider
(read [Phone app login](#phone-app-login)). Allow the scopes `openid`, `email`,
`profile` and `offline_access`. Select the grant types "Authorization Code" and "Refresh Token" (a provider
created through the API has none, and then every login fails with `invalid_request`). Select a signing key, because
the hub accepts only RS256, ES256 and EdDSA. Keep the ID token lifetime short. This works the same in `oidc` and `proxy-jwt`
mode. In `proxy-jwt` mode you must also let paths that start with `/cli/` through the proxy without its login
(in the Authentik proxy provider, add `^/cli/` to the unauthenticated paths). The hub still requires a valid token
on every `/cli/api` route.

The CLI client has these requirements in any provider:

1. The client is public. It has no secret. It uses PKCE (S256).
2. The redirect URI is `http://127.0.0.1:<port>/callback`, and the port changes at every login. The provider must accept any port on `127.0.0.1`, for example with a regular expression.
3. The provider allows the grant types "authorization code" and "refresh token".
4. The provider allows the scopes `openid`, `email`, `profile` and `offline_access`. It also allows the role scope, if you set one.
5. The ID token is signed with RS256, ES256 or EdDSA, and its audience is the `client_id`.
6. The ID token carries the same role claim as the web login.

The hub checks the signature of each CLI token with the keys at `jwks_url`.

## Forward auth with a signed JWT (proxy-jwt)

In `proxy-jwt` mode the hub does not log users in. A reverse proxy in front of the hub does it (forward auth: the proxy asks an auth server about each request). The proxy then adds a header with a signed JWT to each request to the hub. This is the second security model. It fits a setup where a forward-auth proxy already protects your services. It also fits a setup that has no OIDC client for the web login.

The hub does not trust the proxy. It trusts only the signature of the JWT:

- The hub checks the signature with the keys at `jwks_url`. You set that URL in the configuration. The hub never takes it from a header.
- The hub checks `iss`, `aud`, `exp` and `nbf`. The algorithm must be RS256, ES256 or EdDSA.
- The hub ignores plain identity headers such as `X-authentik-username` or `Remote-User`. A request sent straight to the hub with a forged header gets 401.
- `trusted_peers` can also limit the TCP peer to the address of the proxy. This is an extra layer, not the main control.
- The checks for CSRF (cross-site request forgery) stay on. There are no `/auth/*` routes. A missing or bad JWT gets 401, not a redirect.

The auth server must sign a JWT with a key that it publishes as a JWKS (JSON Web Key Set). Any proxy and auth server that do this work. The authentik proxy outpost sends the header `X-authentik-jwt`. A forward-auth proxy that sends only plain headers, such as `Remote-User`, is not enough.

```toml
public_url = "https://rc.example.com"

[user_auth]
mode = "proxy-jwt"

[user_auth.proxy_jwt]
header = "X-authentik-jwt"                     # the header that the proxy sends
jwks_url = "<the JWKS URL of the auth server>"
issuer = "<the iss claim of a real token>"
audience = "<the aud claim of a real token>"
trusted_peers = ["10.0.0.2"]                  # optional: the address of the proxy
logout_url = "<the logout URL of the proxy>"  # optional
```

Do not guess the values of `issuer` and `audience`. Decode a real JWT from the header, and copy the `iss` and `aud` claims from it.

The keys are in [proxy-jwt keys](configuration.md#proxy-jwt-keys). The role claim works in the same way as in `oidc` mode.

Keep these limits in mind:

- `/healthz` must be reachable without the proxy login.
- The CLI cannot pass the proxy login. Let paths that start with `/cli/` through the proxy without its login, and add `[cli_auth.oidc]`. The hub still requires a valid token on every `/cli/api` route.
- `session_secret_file` and `[user_auth.oidc]` are not allowed in this mode.

The setup for the authentik proxy outpost is in [Authentik proxy outpost](#authentik-proxy-outpost).

## Trusted network

`user_auth.mode = "trusted-network"` is a quick start without an identity provider. Nobody logs in. The hub admits a request only when the request comes straight from an address in `trusted_peers`, and then the request acts as the one user `trusted-network` with the role `admin`. The web page shows no Log out.

```toml
public_url = "http://100.101.102.103:8080"   # the address that you open: the Tailscale address of this machine

[user_auth]
mode = "trusted-network"
# trusted_peers = ["127.0.0.0/8", "::1", "100.64.0.0/10", "fd7a:115c:a1e0::/48"]   # the default
```

`deploy/install-binary.sh --service --trusted-network` writes this file. It sets `public_url` to the Tailscale address of the machine when `tailscale` is installed, else to `http://localhost:8080`. Pass `--public-url` to choose another address, for example the MagicDNS name of the machine. The service needs no secret, so the script starts it at once.

The hub checks three things on every request, in this order. A request that fails one of them gets 403 with the reason.

1. **No proxy.** The request has none of the headers that a proxy or a tunnel adds: `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `Via`, `CF-Connecting-IP` or `Tailscale-Funnel-Request`. Behind a proxy, the address of the TCP peer is the proxy, often `127.0.0.1`. Without this check, a local nginx, cloudflared, ngrok or Tailscale Funnel would make the whole internet look like this machine.
2. **A trusted address.** The address of the TCP peer is in `trusted_peers`. The hub never reads an address from a header. The default is this machine (`127.0.0.0/8`, `::1`) and the Tailscale network (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). A LAN is trusted only when you name it, for example `"192.168.1.0/24"`. `trusted_peers` accepts only loopback, private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), Tailscale and unique local (`fc00::/7`) ranges. Any other entry stops the start, so the hub cannot be opened to the internet by mistake.
3. **The right name.** The `Host` header is the host and port of `public_url`, or `localhost`, `127.0.0.1` or `[::1]` with the `port` of the configuration. This stops DNS rebinding, where a web page that you visit points its own name at your machine and reads the hub. Open the hub at `public_url`. Any other name is refused.

The CSRF check of the API stays on, so a write from a page of another origin is refused too.

Keep these limits in mind:

- Anyone who can reach the hub from a trusted address is `admin`, and an admin can run any command as the run-as user. On Tailscale, that is every device of your tailnet. Do not use this mode on a tailnet that you share with other people, or on a LAN that you do not control.
- Every user and every program on the hub machine is trusted too, because each can connect from `127.0.0.1`. Use this mode only on a machine where you are the only user.
- A tunnel that forwards plain TCP adds no header. If you forward the port of the hub to the internet with such a tunnel, only the `Host` check stays in the way. Do not do that.
- Tailscale Serve and Funnel are refused, because they add `X-Forwarded-For`. Open `http://` at the Tailscale address instead. Tailscale encrypts the traffic.
- The page is plain `http://`, so push notifications, which need https, do not work. Sudo approval needs an IdP.
- The CLI passes the same checks, with no token: `claude-rc login --hub <public_url>` saves only the address. `[cli_auth.oidc]` is not allowed in this mode. Read [A hub without login](cli.md#a-hub-without-login).
- The audit log names the user `trusted-network` for every request.
- `allowed_users`, the role keys, `session_secret_file`, `session_ttl_hours`, `[user_auth.oidc]` and `[user_auth.proxy_jwt]` are not allowed in this mode.

To move to logins later, set `user_auth.mode = "oidc"` and add the OIDC keys. Nothing else changes.

## Authentik setup script

The script `scripts/authentik-setup.ts` sets up authentik for the hub. It creates the web provider and application, the CLI provider and application, the role mapping, the three role groups, and the access bindings. It needs the address of authentik and an API token of an admin. It shows a plan and changes nothing, unless you pass `--apply`. You can run it again. It changes only what differs.

A host with the release binary has no Bun. The binary runs the same setup as `claude-rc-launcher authentik-setup`, with the same flags and environment variables. For example, `claude-rc-launcher authentik-setup --public-url https://rc.example.com --admin-user alex` shows the plan.

```sh
export AUTHENTIK_URL=https://auth.example.com
export AUTHENTIK_TOKEN=<an API token of an admin>
bun scripts/authentik-setup.ts --public-url https://rc.example.com --admin-user alex            # shows the plan
bun scripts/authentik-setup.ts --public-url https://rc.example.com --admin-user alex --apply   # makes the changes
```

After a run with `--apply`, the script prints the settings for `config.toml`. It never prints the client secret. It writes the secret to a file with mode 600 only when you ask for a file: pass `--secret-file <path>` (or `CLAUDERC_SECRET_FILE`), or `--write-hub-config`. Without one of them, the script writes no secret and says so. You can then copy the secret from the provider in authentik. The script does not replace an existing file, unless you pass `--force`.

To let the script write the hub settings, pass `--write-hub-config /etc/claude-rc-launcher`. The script then writes `oidc-client.secret` and the keys in `config.toml` in that directory. It makes the backup `config.toml.bak` first. It keeps a value that you set yourself, unless you pass `--force`. The script needs the right to write in that directory.

Pass `--interactive` to answer questions instead of flags. Each question shows the current value in brackets, and an empty answer keeps it. This needs a terminal.

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--public-url` | `CLAUDERC_PUBLIC_URL` | none, required |
| `--web-slug`, `--cli-slug` | `CLAUDERC_WEB_SLUG`, `CLAUDERC_CLI_SLUG` | `claude-rc-launcher`, `claude-rc-cli` |
| `--web-name`, `--cli-name` | `CLAUDERC_WEB_NAME`, `CLAUDERC_CLI_NAME` | `Claude RC launcher`, `Claude RC CLI` |
| `--group-prefix` | `CLAUDERC_GROUP_PREFIX` | `ak-clauderc` (groups `-admins`, `-writers`, `-ro`) |
| `--claim`, `--scope` | `CLAUDERC_CLAIM`, `CLAUDERC_SCOPE` | `clauderc_role`, `clauderc` |
| `--admin-user` | `CLAUDERC_ADMIN_USER` | none |
| `--secret-file` | `CLAUDERC_SECRET_FILE` | none. The file for the client secret of the web application. Without it, and without `--write-hub-config`, the script writes no secret |
| `--remove-old-hub` | none | off |
| `--sudo` | `CLAUDERC_SUDO=1` | off |
| `--sudo-slug` | `CLAUDERC_SUDO_SLUG` | `claude-rc-sudo` |
| `--blueprint-folder` | `CLAUDERC_BLUEPRINT_FOLDER` | `/srv/claude-rc/authentik-blueprints`. An absolute path. The folder that the printed `[authentik_blueprint]` table names. Used with `--sudo`: the setup checks it when it exists on this machine |
| `--updater-token-file` | `CLAUDERC_UPDATER_TOKEN_FILE` | none. Used with `--sudo`: the file for the view token of the updater. Without it, the script prints the token once |

If you change `--claim` or `--scope`, the printed settings carry the same names. Use them in `role_claim` and `role_scope`.

### Sudo approval

The script can also set up sudo approval for sessions. It does this only when you ask for it. Pass `--sudo`, or set `CLAUDERC_SUDO=1`. With `--interactive`, the script asks `Set up sudo approval for sessions? [y/N]` after the other questions. If you answer `y`, it then asks for the slug of the sudo application.

For the sudo part, `AUTHENTIK_URL` must be the public https address of authentik. The script builds the sudo issuer from it, and the nodes refuse an issuer that is not https.

The sudo part needs `--public-url`, because authentik sends the browser back to `<public url>/sudo/callback`. It also needs an API token of an authentik admin. A token with fewer rights gets the answer 403. The script then names the object that it could not read or make, and it says that the token needs admin rights in authentik.

The sudo part makes these objects in authentik. Each name starts with the slug, which is `claude-rc-sudo` by default.

- The key pair `claude-rc-sudo signing`. This is an ES256 key that only the sudo application uses. The nodes pin its public key.
- The stage `claude-rc-sudo passkey`. It asks for a passkey every time.
- The prompt fields `claude-rc-sudo show` and `claude-rc-sudo check`, the policy `claude-rc-sudo validate`, and the stage `claude-rc-sudo prompt`. The page shows the command, and the policy checks that the page showed the same request that authentik approves.
- The flow `claude-rc-sudo-authorization`, with the prompt stage first and the passkey stage second.
- The provider `Provider for claude-rc-sudo` and the application `claude-rc-sudo`. Only the admin role group can open the application.

The script never makes the web or CLI provider use the sudo key. The sudo slug must differ from the web and CLI slugs.

The script reports these problems and changes nothing about them. Fix them in authentik, then run the script again.

- A policy binding on the sudo flow or on one of its stage bindings. Authentik caches such results, and a policy there can hide the page that shows the command.
- Another stage in the flow, or one of the two stages bound twice.
- A binding on the sudo application for anything but the admin role group.
- A key pair with the sudo key name that is not an ECDSA key. The provider then keeps its key.
- An application with the sudo slug that uses another provider.

If the binding of the admin role group is turned off or negated, the script sets it back.

After a run with `--apply`, the script prints the settings for the hub with a `[sudo]` table. It also prints these lines for the nodes:

```text
sudo issuer: https://auth.example.com/application/o/claude-rc-sudo/
sudo client id: <client id>
sudo key fingerprint: <64 hex characters>
sudo key (JWK): {"kid":"...","kty":"EC","crv":"P-256","x":"...","y":"..."}
```

The fingerprint is the SHA-256 of the public key. Give the issuer, the client id and the fingerprint to each node that runs sudo approval. The node install reads the public key from authentik and shows its fingerprint. Check that the two fingerprints are the same. Never give the client secret to a node. Only the hub needs it.

With `--write-hub-config`, the script also writes the `[sudo]` keys in `config.toml` and the client secret to `sudo-client.secret` in the same directory, with mode 600. Without `--write-hub-config`, copy the client secret of the sudo provider from authentik into that file yourself.

#### How an approved command runs

The helper on the node runs an approved command with these rules.

- The command runs in the folder `/`. The folder of the session is not used, because the session can write it.
- The command gets standard input from `/dev/null`. It cannot ask a question. Use a flag such as `-y` for a question that the command would ask.
- Name every file with an absolute path. A relative path starts at `/`.
- The helper refuses a program or a folder that a user other than root can write. It checks the program, the folder and every folder above them, with links resolved. A group or world write bit makes a folder unsafe, also when the sticky bit is set. The helper refuses before it uses the ticket, and nothing runs.

### Keep the sudo objects in step with the release

Each release has the file `claude-rc-sudo-blueprint.yaml`. It is an authentik blueprint with the full sudo structure: the stages, the prompt fields, the three expressions, the flow, its stage bindings, the provider settings, the application and its binding for the admin group. The file `claude-rc-sudo-blueprint.expect.json` lists the values that the update reads back. Both files are in `SHA256SUMS`.

The release is the source of the sudo objects. When a node on the authentik host updates, the update moves the blueprint into a folder that authentik watches. Authentik then applies it. A person who wants other sudo objects changes the release, not authentik.

A hand edit of a sudo object in authentik stays until somebody repairs it. Authentik applies a blueprint only when the file changes. The read-back of each update finds the edit and reports it. The update does not repair it. To repair it, run `authentik-setup --sudo --apply` with an admin token. The message of the update names this command.

The blueprint sets no client id and no client secret. It does not create the signing key. The first setup does that.

#### One-time setup

Do this once, on the authentik host. The host must run a node or hub agent that updates itself.

1. Make a folder that only root can write, for example `/srv/claude-rc/authentik-blueprints`. The agent refuses the folder unless root owns it and every folder above it, and no group or other user can write any of them. A parent with a group or ACL write right is refused. For example, `/opt` has such a right on some hosts. `getfacl` shows these rights. The setup checks the folder in step 5 and names the folder that fails.
2. Mount the folder at `/blueprints/claude-rc` in the authentik server container and in the worker container. With Docker Compose, add this line to the `volumes` of both services:

   ```yaml
   - /srv/claude-rc/authentik-blueprints:/blueprints/claude-rc:ro
   ```

3. Put the file `claude-rc-sudo-blueprint.yaml` of the release into the folder as `sudo.yaml`. Authentik refuses a blueprint instance whose file does not exist.
4. Restart the two containers so that they see the mount.
5. Run the setup with an admin token. Pass the file for the token of the updater:

   ```sh
   export AUTHENTIK_URL=https://auth.example.com
   export AUTHENTIK_TOKEN=<an API token of an admin>
   claude-rc-launcher authentik-setup --sudo --apply --public-url https://rc.example.com \
     --admin-user alex --updater-token-file /etc/claude-rc/authentik-updater.token
   ```

   If your folder is not `/srv/claude-rc/authentik-blueprints`, add `--blueprint-folder <absolute path>`. With `--sudo`, the setup checks the folder when it exists on the machine where the setup runs. It checks it with the rule of the agent, and it checks that `sudo.yaml` is in it. A problem stops the setup before it makes any change. When the folder is not on that machine, the setup prints a note and cannot check it.

6. Copy the printed `[authentik_blueprint]` table into the configuration of the agent on the authentik host. Read [Configuration](configuration.md#the-configuration-file). The `folder` is the folder of step 1. Restart the agent.

The setup makes these objects. A second run changes nothing.

- The blueprint instance `claude-rc sudo`. Its path is `claude-rc/sudo.yaml`. Its context holds `public_url`, `slug` and `admin_group`. If authentik already made an instance for the file, the setup takes it over by its path and sets the context. Authentik does not apply a file again when the context changes. So the setup applies the instance itself after it makes or changes it, and it waits up to 60 seconds for the status `successful`. A run also applies an instance that is not `successful`, so you can run the setup again to repair one. If the apply fails, the setup names the status. Then look at the instance in authentik, under Customization, Blueprints.
- The service account `<slug>-updater` and a role with the same name.
- An API token for the account. The setup writes it to the given file with mode 600, or it prints the token once. A later run does not show it again.

The role has view rights only. It has no right to change anything. It has no right on the provider, because the provider holds the client secret. The view rights are:

- View on each object that `expect.json` names: the key pair, the stages, the prompt fields, the policy, the flow, the application and the admin group.
- View on the blueprint instance.
- View on all flow stage bindings and on all policy bindings. This is a deliberate choice. With a right on single objects, authentik lists only those objects. A stage binding or a policy that somebody added by hand would then stay hidden from the safety checks of the update. These two models hold no secret. The view on all policy bindings also shows which groups and users are bound to every application, not only to the sudo application.

The view right on the admin group lets the token read the member list of that group.

The setup reuses an account, a role or a token that exists by the same name only when it can do nothing but view. It reports a problem and stops when the account is not a service account, is a superuser, is in a group or has another role. It also reports every right of the role that is not a view right. It does not remove any right.

A new `public_url` needs the setup again, because the context of the blueprint instance holds it.

#### The first release with these parts

The old agent installs the first release with these parts. After that update, the node has the new agent with the old helper and the old expressions. Update the node a second time. Or run `elevate install` on each node, and run `authentik-setup --sudo --apply` once. Read [The sudo helper and the authentik blueprint](updates.md#the-sudo-helper-and-the-authentik-blueprint).

## Authentik by hand

Use these steps with another setup, or when you do not want to run the script.

1. Applications > Providers > Create > **OAuth2/OpenID Provider**.
2. Client type: **Confidential**. Note the client ID and secret.
3. Redirect URI (strict): `https://rc.example.com/auth/callback` (i.e. `public_url/auth/callback`).
4. Scopes: `openid`, `email`, `profile`, and `offline_access` if you use the phone app. Grant types: "Authorization Code", and also "Refresh Token" for the phone app. For the phone app, also set "Refresh Token threshold" to `days=7`.
5. Create an **Application** using that provider; its slug gives the issuer URL
   `https://<authentik>/application/o/<slug>/` (use this as `user_auth.oidc.issuer`).
6. **Bind the application to the intended users/groups** (Application > Policy / Group / User
   Bindings). This is the access control.
7. **Add the role claim.** Customization > Property Mappings > Create > **Scope Mapping**. Set the name to
   `clauderc role` and the scope name to `clauderc`. Use this expression:

   ```python
   roles = [g.attributes.get("clauderc_role") for g in request.user.ak_groups.all()]
   return {"clauderc_role": [r for r in roles if r]}
   ```

   Add the mapping to the provider of the web login, and to the provider of the CLI login. A user in no role group gets
   `user_auth.default_role`.
8. **Set the role of each group.** Directory > Groups > the group > Attributes. Add `clauderc_role: admin`, or `write`,
   `read`, or `none`. A user who is in several role groups gets the highest role. Put each user in a group.
   Attach the mapping (step 7) and set the groups before you upgrade the hub.

9. **Let the role groups sign in.** Open each of the two applications, then Policy / Group / User Bindings. Bind each role group. A user who is in no bound group sees "Permission denied" at the login.

## Authentik proxy outpost

> The exact claims, issuer, audience and JWKS URL must be confirmed against your Authentik. Decode a real
> `X-authentik-jwt` header value and read them from the token. The header name is not in the token.
> `header` is the name of the header that you forward, for example `X-authentik-jwt`.

1. Create a **Proxy Provider** (forward auth, single application) and an application bound to the intended
   users/groups, and add it to the embedded or a dedicated outpost.
2. Set `[user_auth.proxy_jwt]`. Take `issuer`, `audience` and `jwks_url` from the decoded token. Set `header`
   to the name of the header that you forward, for example `X-authentik-jwt`.
3. Behind Traefik use a forward-auth middleware that copies the JWT to the hub, and route the outpost's own
   path to the outpost:

```yaml
http:
  middlewares:
    authentik:
      forwardAuth:
        address: http://authentik-outpost:9000/outpost.goauthentik.io/auth/traefik
        trustForwardHeader: true
        authResponseHeaders:
          - X-authentik-jwt
          - X-authentik-username
  routers:
    claude-rc:
      rule: Host(`rc.example.com`)
      middlewares: [authentik]
      service: claude-rc
    claude-rc-outpost:
      rule: Host(`rc.example.com`) && PathPrefix(`/outpost.goauthentik.io/`)
      service: authentik-outpost
    claude-rc-health:                 # /healthz must be reachable without authentication
      rule: Host(`rc.example.com`) && Path(`/healthz`)
      service: claude-rc
```

Only the verified JWT is trusted; `X-authentik-username` is ignored. Set `trusted_peers` to the proxy's
address as an extra layer.

## Nodes need no IdP

Nodes need no Authentik setup. The hub does not use an account at the identity provider to call nodes.
It signs each request with its own key. Run `claude-rc node config` or `claude-rc node setup` to give a node
the hub public key (see [Command-line client](cli.md)).
