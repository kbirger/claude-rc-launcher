# Configuration

This page is the reference for `config.toml`. It also explains the trust file of Claude Code, the run-as user, user scope, and the systemd unit that the launcher writes for each instance.

The keys for login are on this page. The page [Authentication](authentication.md) explains how to choose a login mode and how to set up the identity provider. The keys for nodes are on [Multiple hosts](multi-host.md#configuration-keys-for-the-hub-and-the-nodes).

## The configuration file

One TOML file: `--config <path>`, else `CLAUDE_RC_CONFIG`, else `/etc/claude-rc-launcher/config.toml`.
No other environment variable is read. Unknown keys are errors (reported by dotted path), and all
problems are reported together at startup. Secrets are never inline: each is a `*_file` path
(relative to the config file's directory; one trailing newline is trimmed). On Linux a secret file
that is group- or world-accessible is an error (`chmod 600`). `deploy/config.example.toml` shows every key.

### Run from a checkout

To run on Linux or Windows without touching `/etc`, put your `config.toml` and its secret
files in `.local-data/` (Git ignores it). Then run `bun run dev:local` (watch mode) or `bun run start:local`. Both
pass `--config .local-data/config.toml --local`. `--local` sets the hub's `public_url` to `http://localhost:<port>`
(the config's `port`), so the OIDC redirect URI is `http://localhost:<port>/auth/callback` whatever `public_url` says.
Register that redirect URI with your OIDC provider. `--local` is an error on a node.

| Key                                               | Default                                                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                                            | `hub`                                                                                    | `hub` or `node` (see [Multiple hosts](multi-host.md))                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `name`                                            | hostname                                                                                 | Display name of this host                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `port`                                            | `8080`                                                                                   | Listen port                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `host`                                            | `0.0.0.0`                                                                                | Listen address (use `127.0.0.1` if the proxy is local)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `local_node`                                      | `embedded`                                                                               | Hub only. `embedded`: the hub also runs the sessions of its own machine, as the host `local`. `none`: the hub runs no sessions. See [A hub without sessions](#a-hub-without-sessions)                                                                                                                                                                                                                                                                                            |
| `ssh.maintenance_node`                            | `local`, or none with `local_node = "none"`                                              | Hub only. The id of the host that runs `ssh` for the [provisioner key](ssh-delegation.md#the-provisioner-key)                                                                                                                                                                                                                                                                                                                                                                    |
| `public_url`                                      | required                                                                                 | External URL; redirect URI is `public_url/auth/callback`; cookie is `Secure` when https                                                                                                                                                                                                                                                                                                                                                                                          |
| `user_auth.mode`                                  | required                                                                                 | `oidc`, `proxy-jwt` or `trusted-network`. `trusted-network` has no login and admits only trusted addresses: read [Trusted network](authentication.md#trusted-network)                                                                                                                                                                                                                                                                                                            |
| `user_auth.trusted_peers`                         | `["127.0.0.0/8", "::1", "100.64.0.0/10", "fd7a:115c:a1e0::/48"]`                         | `trusted-network` only. The addresses and CIDRs whose requests act as `admin`. Only loopback, private, Tailscale (`100.64.0.0/10`) and unique local (`fc00::/7`) ranges are accepted. `[]` is an error                                                                                                                                                                                                                                                                           |
| `user_auth.allowed_users`                         | unset                                                                                    | Usernames or emails allowed to log in. Not the accounts that sessions run as: that is `instance.allowed_run_as`. An email that the IdP marks `email_verified: false` never matches, so that user must match by username. The list is checked on every request. A user who is removed from it loses access as soon as the hub runs with the new list. A user who is removed at the IdP keeps a browser session for up to 12 hours. Omit = anyone the IdP admits. `[]` is an error |
| `user_auth.default_role`                          | `read`                                                                                   | Role of a user whose token has no role claim: `read`, `write`, or `admin`. See [Roles](authentication.md#roles)                                                                                                                                                                                                                                                                                                                                                                  |
| `user_auth.role_claim`                            | `clauderc_role`                                                                          | Name of the claim that carries the role. The value is one text value or a list of text values                                                                                                                                                                                                                                                                                                                                                                                    |
| `user_auth.role_scope`                            | `clauderc`                                                                               | Extra scope that the hub and the CLI ask the provider for. An empty string asks for none                                                                                                                                                                                                                                                                                                                                                                                         |
| `user_auth.run_as_claim`                          | unset                                                                                    | Name of the claim with the accounts that each person may run sessions as, for example `clauderc_run_as`. The hub sends the list to the node in its signed request. Unset: no list. Read [Run-as policy](#run-as-policy)                                                                                                                                                                                                                                                          |
| `user_auth.role_map`                              | none                                                                                     | Optional table that turns claim values into roles, for example `"clauderc-admins" = "admin"`. A value of `none` refuses the person                                                                                                                                                                                                                                                                                                                                               |
| `user_auth.session_ttl_hours`                     | `12`                                                                                     | Lifetime of the browser session cookie in hours (`oidc` only). A role change reaches a browser user at the next login                                                                                                                                                                                                                                                                                                                                                            |
| `user_auth.session_secret_file`                   | required for `oidc`                                                                      | At least 32 chars: `openssl rand -hex 32`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `user_auth.oidc.issuer`                           | required                                                                                 | Issuer URL (discovery). Must be https; `http://` only for localhost/127.0.0.1/::1 or with `allow_insecure = true`                                                                                                                                                                                                                                                                                                                                                                |
| `user_auth.oidc.allow_insecure`                   | `false`                                                                                  | Permits a non-loopback `http://` issuer. INSECURE: ID tokens are not signature-verified, a network attacker can forge logins. Do not use in production                                                                                                                                                                                                                                                                                                                           |
| `user_auth.oidc.client_id` / `client_secret_file` | required                                                                                 | From the provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sudo.issuer`                                     | unset                                                                                    | Issuer URL of the authentik application that signs sudo requests. The `[sudo]` table turns sudo approval on. All three `sudo` keys are then required. Must be https. `http://` is only for localhost, 127.0.0.1 and ::1                                                                                                                                                                                                                                                          |
| `sudo.client_id`                                  | required with `[sudo]`                                                                   | Client id of that application                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sudo.client_secret_file`                         | required with `[sudo]`                                                                   | File with the client secret. The path is relative to the folder of the configuration file. The file must have mode 600                                                                                                                                                                                                                                                                                                                                                           |
| `authentik_blueprint.folder`                      | unset                                                                                    | Only on the authentik host, hub or node. The `[authentik_blueprint]` table makes the update put the release sudo blueprint there and read authentik back. All three keys are then required. The folder holds `sudo.yaml`: it is the `claude-rc` folder inside the folder that authentik watches. It must exist and be absolute                                                                                                                                                   |
| `authentik_blueprint.url`                         | required with `[authentik_blueprint]`                                                    | The URL of authentik for the read-back. Must be https. `http://` is only for localhost, 127.0.0.1 and ::1                                                                                                                                                                                                                                                                                                                                                                        |
| `authentik_blueprint.token_file`                  | required with `[authentik_blueprint]`                                                    | Absolute path of the file with the view-only API token that `authentik-setup` made for the updater. The update reads the file, not the start of the agent: a missing or unreadable file shows as a failed authentik part of the update, and the agent still starts and updates. The file must have mode 600. This token cannot write                                                                                                                                             |
| `instance.roots`                                  | `[service_home]`                                                                         | Allowed directories; every entry must be absolute. Symlinks resolved; escapes refused                                                                                                                                                                                                                                                                                                                                                                                            |
| `instance.scope`                                  | `system`                                                                                 | `system`, or `user`: a single-user node that runs as `service_user` with `systemctl --user` (see "User scope" below)                                                                                                                                                                                                                                                                                                                                                             |
| `instance.unit_dir`                               | `/etc/systemd/system`, or `<service_home>/.config/systemd/user` for user scope           | Where unit files are written                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `instance.service_user`                           | `root`                                                                                   | `User=` of generated units                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `instance.allowed_run_as`                         | `["*"]` when the node runs as root, and on Windows; else `[service_user]`                | The accounts that the node runs sessions as and installs SSH keys for, or `["*"]` alone for every account it can switch to. Also holds for the service user. Read [Run-as policy](#run-as-policy)                                                                                                                                                                                                                                                                                |
| `instance.service_home`                           | `/root` or `/home/<service_user>`                                                        | `HOME` of instances                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `instance.service_path`                           | `<service_home>/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` | `PATH` of instances                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `instance.ssh_auth_sock`                          | unset                                                                                    | Path to an ssh-agent socket. If set, emitted as `Environment=SSH_AUTH_SOCK=...` in every generated unit                                                                                                                                                                                                                                                                                                                                                                          |
| `instance.claude_bin`                             | `<service_home>/.local/bin/claude`                                                       | Claude executable used in `ExecStart`. Must be absolute                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `instance.claude_rc_args`                         | `["--spawn","same-dir"]`                                                                 | Array of args after `remote-control --name <name>`; operator-only                                                                                                                                                                                                                                                                                                                                                                                                                |
| `instance.install_skill`                          | `true`                                                                                   | The node puts the `ssh-access` skill into the home of each user that its instances run as. Set `false` to turn this off. See [SSH delegation](ssh-delegation.md#the-ssh-access-skill)                                                                                                                                                                                                                                                                                            |
| `instance.install_ssh_config`                     | `true`                                                                                   | The node writes an ssh config for the targets into `~/.ssh` of its account, and one `Include` line into `~/.ssh/config`. A session can then ask for access with a plain `ssh <target>`. Set `false` to turn this off. The node then removes its files and leaves the `Include` line. See [SSH delegation](ssh-delegation.md#access-on-the-first-connection)                                                                                                                      |
| `instance.name_prefix`                            | empty                                                                                    | Prefix for the default `--name`. Names must match `^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$`                                                                                                                                                                                                                                                                                                                                                                                          |

The table `[authentik_blueprint]` is for the authentik host only. `authentik-setup --sudo --apply` prints it. Read [Keep the sudo objects in step with the release](authentication.md#keep-the-sudo-objects-in-step-with-the-release). An example:

```toml
[authentik_blueprint]
folder = "/srv/claude-rc/authentik-blueprints"
url = "https://auth.example.com"
token_file = "/etc/claude-rc/authentik-updater.token"
```

Sudo approval needs `public_url`. Authentik sends the browser back to `public_url/sudo/callback`, so that address is the only redirect address of the sudo application. Without the `[sudo]` table, the hub is not set up for sudo. It refuses every sudo request with the text `sudo approval is not set up on the hub`.

The default does not contain `--no-create-session-in-dir`. A server that starts with this flag refuses to restart while its folder has a recoverable session.

## State folder

The hub keeps its files in the state folder, set by the top-level key `state_dir` (default `/var/lib/claude-rc-launcher`). The folder `<state_dir>/push/` holds the push notifications. It has the file `vapid.json`, which is the key pair of the hub, and the file `subscriptions.json`, which lists the devices and the role of their users. The files have mode 600 and the folder has mode 700. There is no setting for push. The hub uses `public_url` as the VAPID subject. Push needs an https `public_url`. Read [SSH delegation](ssh-delegation.md#notifications).

## A hub without sessions

With `local_node = "none"`, the hub only serves the web page and controls the nodes. It then can run in an account of
its own, away from every session, so that no session can read the hub key. The sessions of the hub machine run in a
node with another account. `deploy/install-binary.sh --service --hub-only` sets up such a hub. See
[Hub in its own account](install.md#hub-in-its-own-account).

- The host `local` stays in the node list, but only as the hub: its version and its update. It has no instances, no
  sessions, no SSH access and no sudo. The web page leaves it out of the session views and of the New dialog. Its other
  routes answer 404 `this hub runs no sessions of its own: choose a node`.
- The `claude-rc` client uses the host `local` by default, so give it the node with `--host <id>`.
- An `[instance]` table is an error, so that a file that expects sessions on the hub fails at the start.
- The update works in the home of the account that runs the hub, as on a [single-user node](#user-scope-instancescope--user).
  A hub that runs as root keeps the layout of a system service.
- The provisioner key needs `ssh.maintenance_node`, the id of a node. That node must run this release or a later one, and
  it needs the OpenSSH client. If you add or change the key, install the provisioner of each target again, because the
  key line allows the address of one host only.
- `[authentik_blueprint]` belongs in the config of the node on the authentik host. The account of the hub usually cannot
  write the folder that authentik watches.

```toml
mode = "hub"
local_node = "none"
state_dir = "/var/lib/claude-rc-hub/.local/state/claude-rc-launcher"

[ssh]
maintenance_node = "homeserver"
```

## proxy-jwt keys

With `user_auth.mode = "proxy-jwt"` the hub does not log users in itself; a reverse proxy (Authentik's
proxy outpost) authenticates the browser and passes a **signed JWT** in a header. Identity comes only from
that verified JWT (signature via `jwks_url`, `iss`, `aud`, `exp`/`nbf`, algorithms RS256/ES256/EdDSA).
Plain headers such as `X-authentik-username` are ignored, so a request sent straight to the hub with a
forged identity gets 401. No `/auth/*` routes exist; a missing or invalid JWT is 401 (no redirect).
CSRF checks stay mandatory.

| Key                                       | Meaning                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `user_auth.proxy_jwt.header`              | Header carrying the JWT, e.g. `X-authentik-jwt`                                                                                |
| `user_auth.proxy_jwt.jwks_url`            | Where to fetch the signing keys (https, or loopback http). Configured, never taken from a header                               |
| `user_auth.proxy_jwt.issuer` / `audience` | Required values of `iss` / `aud`                                                                                               |
| `user_auth.proxy_jwt.trusted_peers`       | Optional list of IPs/CIDRs; when set, the TCP peer must match or the request is 403. Defence in depth, not the primary control |
| `user_auth.proxy_jwt.logout_url`          | Optional; returned by `/api/me` and used by the UI instead of `/auth/logout`                                                   |

`session_secret_file` and `[user_auth.oidc]` are not allowed in this mode.

## User scope (`instance.scope = "user"`)

User scope is the mode of a **single-user node**: the node runs as one ordinary account, starts sessions only as that
account, and needs no root after the install. `deploy/install-binary.sh --service --node --user <name>` sets it up.
See [Single-user node](install.md#single-user-node).

- The launcher is a unit of the account's own systemd manager (`~/.config/systemd/user/claude-rc-launcher.service`),
  with `loginctl enable-linger <user>` so that it starts at boot. The binary is `~/.local/bin/claude-rc-launcher`.
- Generated session units omit `User=` (a user manager cannot switch users) and use `WantedBy=default.target`.
- The SSH and sudo control sockets are in `$XDG_RUNTIME_DIR/claude-rc-ssh` (else `/run/user/<uid>/claude-rc-ssh`),
  not in `/run/claude-rc-ssh`, which only root can make.
- Sudo approvers: the node runs `devices list` and `devices apply` of the helper through `sudo -n`, with the line that
  `elevate install --service-user <user>` adds. Without that line the hub shows that the node has no sudo.
- Self-update replaces `~/.local/bin/claude-rc-launcher` and restarts the unit through the user manager. It skips the
  sudo helper, which is a root binary: run `sudo ~<user>/.local/bin/claude-rc-launcher elevate update` after the update.

User scope cannot run an instance as another user. The web dialog hides the user selector. The API and the CLI
reject any `user` other than the configured `service_user` with a 400.

A hub with sessions must not run in user scope: its sessions would run as the hub's own account and could read the hub
key. The hub logs a warning at start when it does. A [hub without sessions](#a-hub-without-sessions) has no such problem.

## Trusted folders and the run-as user

Claude Code asks you to trust a folder the first time you use it. It stores the answer per operating system user in
that user's `~/.claude.json`, as `projects["<path>"].hasTrustDialogAccepted`. A folder also counts as trusted when
a parent folder is trusted, but not when a git repository starts between the two. So a repository needs its own entry,
also below a trusted folder. That entry covers the folders in the repository.

- The node makes sure that the folder is trusted before it starts or restarts an instance. An untrusted start never succeeds silently.
- The web dialog shows untrusted folders in gray with a lock. You can still open one. The dialog then asks at once, and
  shows "Trust and start" in place of "Start here". The node writes the entry only after you choose it.
- If the trust of an instance folder goes away later, "Restart" asks for it: choose "Trust and restart".
- Claude Code also accepts a git worktree whose main repository is trusted. The node does not check that, so it can ask
  about such a worktree once.
- The web dialog shows an icon before each folder name: a plain folder, a git repo with no GitHub remote, or a GitHub repo.
  A repo whose remotes are all elsewhere, such as GitLab, shows the git icon. A worktree or a submodule shows the git icon.
  The node reads only `.git/config` to decide. It ignores a symlinked `.git` or `config`: a symlinked `.git` shows the folder icon and a symlinked `config` shows the git icon. A root folder that is itself a repo always shows the folder icon, because the node does not classify roots. An older node sends no kind, so the dialog shows only the folder icon.
- The CLI needs `--force` to add trust. Without it, the start fails.
- The selected user runs the unit (`User=`) and owns the trust file. When the node writes the file, it keeps the file mode.
  It gives the file to the UID and GID of that user in `/etc/passwd`.
- Only the node writes the trust file into the home of another user. It does this only as root. For its `local`
  host, the hub is the node.
- The node refuses a `~/.claude.json` that is a symlink, has more than one hard link, is not a regular file, or is
  larger than 1 MiB. The folders then show as not trusted, and "Trust and start" fails with a 500. The node does not
  change the file or the target of the link.
- A new folder from the web dialog belongs to the selected user. If no user is selected and the node runs as root,
  the folder belongs to the configured `service_user`.
- The roots do not follow the selected user. They come from `instance.roots`, and the default is `service_home`. If the
  selected user cannot read the folder, the unit fails.
- The list has the accounts of `instance.allowed_run_as` (read [Run-as policy](#run-as-policy)). With `["*"]` it has
  `root`, every account with UID 1000 or higher, a real login shell and an existing home, and the configured
  `service_user`.
- One folder has one instance, whatever the user. A second start gets a 409 that names the first user.
- Switching users needs a node that runs as root in system scope. Otherwise the selector is hidden.

## Run-as policy

Two lists decide which accounts a node runs sessions as. The node checks both.

Do not confuse `instance.allowed_run_as` with `user_auth.allowed_users`. `allowed_users` is a hub key: it lists the
people (IdP usernames or emails) who may sign in to the hub. `allowed_run_as` is a node key: it lists the Linux or
Windows accounts that the node may run sessions as. The sudo lists of `elevate install` (`--user`, `--approver`) are a
third thing: they only decide who may use and approve `claude-rc sudo`.

1. **The ceiling of the node**, `instance.allowed_run_as`. `["*"]` allows every account that the node can switch to.
   Without the key, a node keeps the behaviour from before the key existed: a Linux node that runs as root allows every
   account, a Linux node that does not run as root runs sessions only as its `service_user`, and a Windows node offers
   its account and, on an administrator service, the `(admin)` entry. A list also holds for the service user: a list
   without it refuses a default start.
2. **The list of the person**, when the hub sets `user_auth.run_as_claim`. The identity provider sends each person's
   accounts in that claim, and the hub copies them into its signed request to the node. The node allows only accounts
   that are on both lists. The `service_user` is on every person's list. A person whose token has no such claim can
   use only the service user. Without `run_as_claim` the hub sends no list, and only the ceiling applies.

The checks cover a start, a new folder, a clone, the folder and GitHub repo lists of a named user, and every write
to an instance that exists, such as a stop, a settings change or a message to a session. A refused account gets a 403:
`run-as not allowed on this node` (ceiling) or `run-as not allowed for this person` (the person's list). Reads of an
instance stay open. The user selector shows only the accounts that pass both lists.

Naming a user still needs the `admin` role on the hub. A caller with a shared secret names no person, so only the
ceiling applies to it.

The ceiling is the only limit that holds if the hub's signing key is stolen: whoever holds the key can claim to be any
person. To get that protection, set `allowed_run_as` without `root` and use a `service_user` that is not root.

On a Windows node with an administrator service account, the `<account> (admin)` entry is a name of its own. When you
set `allowed_run_as` there, list it to keep offering it, for example `allowed_run_as = ["alice", "alice (admin)"]`.

The policy also holds for the [SSH keys](ssh-delegation.md) that the hub installs on a node as a managed target. A key
gives a login as the account, as a session does, so the install for an account outside the two lists gets the same 403.
On a Windows node, an SSH login of an administrator has the full rights of the account. An install for an
administrator therefore needs its `(admin)` entry on the list. The name must be written as in the target.

A key that was installed before you set the list stays in the key file. Retire the target to remove it: the node allows
the removal for every account.

## What a generated unit looks like

`<UNIT_DIR>/claude-rc-<id>.service`, where `<id>` is the first 12 hex chars of the sha256 of the
directory's real path (one instance per directory):

```ini
# managed-by: claude-rc-launcher path=/srv/claude/projects/monitoring
[Unit]
Description=Claude Code Remote Control Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/srv/claude/projects/monitoring
Environment="HOME=/root"
Environment="PATH=/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# next line only if SSH_AUTH_SOCK is configured
Environment="SSH_AUTH_SOCK=/run/ssh-agent.sock"
ExecStart=/root/.local/bin/claude remote-control --name myhost-monitoring --spawn same-dir
StandardOutput=null
StandardError=journal
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

- **Start** writes the unit, runs `daemon-reload`, then `enable --now`. Instances persist across
  reboot (`WantedBy=multi-user.target` in system scope, `default.target` in user scope; `Restart=always`).
- **Stop** means remove: `disable --now`, delete the unit file, `daemon-reload`. It will not come
  back after reboot.
- The launcher only lists/stops unit files carrying the `managed-by` marker line and the
  `claude-rc-` prefix.
