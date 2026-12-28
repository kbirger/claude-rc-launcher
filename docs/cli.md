# Command-line client

`claude-rc` is the command-line client of the hub. It starts, lists and stops instances, browses and makes folders, clones repositories, and shows and changes instance settings. It also adds, renames and removes nodes, sets up a node, and updates every machine. Pause, resume, restart, sessions, files and permissions are in the [web UI](web-ui.md) only. It runs on any machine and talks to the hub over HTTPS.

## Install the client

**Install it with one line** (Linux x64 is tested; Linux arm64 and macOS x64 and arm64 are built but have not been run on real hardware):

```sh
curl -fsSL https://raw.githubusercontent.com/kbirger/claude-rc-launcher/main/install-cli.sh | sh
```

The script downloads `claude-rc-<os>-<arch>` from the latest release, checks it against that release's `SHA256SUMS`,
and installs it to `/usr/local/bin` (through `sudo` when needed). Set `CLAUDE_RC_PREFIX=$HOME/.local/bin` to install
without sudo, and `CLAUDE_RC_VERSION=v0.2.0` to pick a release. The checksum catches a damaged download. It does not
protect you from a compromised release, so read the script first if that matters to you
(`install-cli.sh` in this repository). The URL above always serves the script on `main`. Each release also carries the script of
that version, for example `https://github.com/kbirger/claude-rc-launcher/releases/download/v0.2.0/install-cli.sh`.

Every argument after `sh -s --` goes to `claude-rc` once it is installed, with your terminal attached, so one line can
install the CLI **and** set up a node (see "Set up a node with one command"):

```sh
curl -fsSL https://raw.githubusercontent.com/kbirger/claude-rc-launcher/main/install-cli.sh \
  | sh -s -- node setup --hub https://rc.example.com --listen 192.168.1.111 --name nas --service-user dev
```

On Windows, the [Windows node installer](install.md#windows-node) installs the client and puts it on the `PATH`
(`install.ps1 -ClientOnly` if you only want the client and no node). You can also download
`claude-rc-windows-x64.exe` from the release and put it where you like. To build the CLI from a clone, run
`bun run build:cli`.

## Enable CLI login on the hub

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
URI in regular expression mode: `^http://127\.0\.0\.1:\d+/callback$`. Allow the scopes `openid`, `email`,
`profile` and `offline_access`. Select the grant types "Authorization Code" and "Refresh Token" (a provider
created through the API has none, and then every login fails with `invalid_request`). Select a signing key, because
the hub accepts only RS256, ES256 and EdDSA. Keep the ID token lifetime short. This works the same in `oidc` and `proxy-jwt`
mode. In `proxy-jwt` mode you must also let paths that start with `/cli/` through the proxy without its login
(in the Authentik proxy provider, add `^/cli/` to the unauthenticated paths). The hub still requires a valid token
on every `/cli/api` route.

### A hub without login

A hub with `user_auth.mode = "trusted-network"` needs no `[cli_auth.oidc]`, and refuses one. The CLI passes the same check as the browser: the request must come straight from an address in `trusted_peers`, with no proxy header, and the hub address must be `public_url`. Read [Trusted network](authentication.md#trusted-network).

```sh
claude-rc login --hub http://100.101.102.103:8080
# signed in to http://100.101.102.103:8080 (the hub runs without login: it trusts this machine's address)
```

`login` reads `GET /cli/config`, which answers `{"login": "trusted-network"}`. Then it calls `GET /cli/api/me` once, so that a machine that the hub refuses fails now, with the reason of the hub. It saves only the hub address. It opens no browser and keeps no token, and `logout` only deletes the file. A plain `http://` hub address is accepted for this login, because no secret travels. If the hub later gets a login, the next command answers that you must run `claude-rc login` again.

## Sign in

`login` always prints the sign-in URL. If the browser runs on the same machine, it finishes by itself. Over ssh, open the URL in a browser on your own machine and sign in. The browser then ends on an error page for `127.0.0.1`, because nothing listens there on your machine. Copy the URL from the address bar and paste it into the terminal. `--no-browser` skips the attempt to open a browser.

```sh
claude-rc login --hub https://rc.example.com     # prints the sign-in URL and tries to open a browser
claude-rc whoami                                 # the signed-in user
claude-rc logout                                 # forget the saved login
```

The login is saved in `~/.config/claude-rc/credentials.json` (`$XDG_CONFIG_HOME` is honored, and `%APPDATA%` is used on Windows). The file holds a refresh token. If group or others can read that file, the CLI refuses it. The CLI reads no other environment variable. To end a login on every machine, revoke it at the identity provider. The hub cannot revoke it.

## Command reference

Every command accepts these flags:

| Flag | Meaning |
|---|---|
| `--host <id>` | The host to act on. The default is `local`, the hub itself. `claude-rc hosts` lists the ids. |
| `--json` | Print machine-readable output. |
| `--help` | Print the usage text. |
| `--version` | Print the version and stop. |

The exit codes are: 0 for success, 1 for an error, and 2 for a login that you must do again.

### Account

| Command | What it does |
|---|---|
| `login --hub <url> [--no-browser]` | Sign in through the browser. |
| `logout` | Forget the saved login. |
| `whoami` | Show the signed-in user. |

### Hosts and instances

| Command | What it does |
|---|---|
| `hosts` | List the id, name and status of every host. |
| `list` | List the instances of a host, with a SETTINGS column. A MEMORY column shows if the node reports memory. |
| `start <path> [--name <n>] [--user <u>] [--force] [--create-session\|--no-create-session] [--spawn same-dir\|worktree]` | Start an instance in a folder. Prints the instance id. |
| `settings <id> [--create-session\|--no-create-session] [--spawn same-dir\|worktree] [--yes]` | Show or change the settings of an instance. A change restarts a running instance. A paused one only saves it. |
| `stop <id>` | Stop and remove an instance. |
| `logs <id> [--lines <n>]` | Show the log lines of an instance. |
| `ls [path] [--user <u>]` | List the folders where you can start an instance. A lock marks a folder that is not trusted. |
| `mkdir <parent> <name> [--user <u>]` | Make a folder. With `--user`, that user owns it. |

### GitHub

| Command | What it does |
|---|---|
| `clone <repo> <parent> [--user <u>] [--name <n>] [--force] [--create-session\|--no-create-session] [--spawn same-dir\|worktree]` | Clone a GitHub repository into a new folder in `<parent>`, start an instance in it, and print the instance id. |
| `repos [--user <u>]` | List your GitHub repositories, grouped by owner. |
| `gh-login [--user <u>]` | Sign in to GitHub on the node, for the run-as user. |

### Nodes

| Command | What it does |
|---|---|
| `host add <id> --url <https-url> [--name <n>] [--server-name <n>] [--fingerprint <f>] [--force]` | Pair a node with the hub. |
| `host rename <id> <name>` | Change the display name of a node. The id stays. |
| `host remove <id>` | Remove a node that `host add` added. |
| `node setup --listen <ip> [--hub <url>] [--name <n>] [--roots /a,/b] [--service-user <u>] [--binary <file>] [--release <tag>] [--force] [--no-sshd] [--sudo --sudo-user <u>... [--sudo-issuer <url> --sudo-client-id <id> --sudo-approver <u>... --sudo-key-fingerprint <hex>\|--sudo-key-file <file>] [--sudo-device-key <file> --sudo-device-fingerprint <hex> [--sudo-device-name <text>]]... [--sudo-fix-sudoers]]` | Run on a new node: install, start and register this machine as a node. `--sudo` also sets up sudo approval. |
| `node config --listen <addr> [--names <a,b>] [--port <n>] [--name <n>] [--roots /a,/b] [--output <file>\|-] [--force]` | Run on a node: write its `config.toml` with the values of the hub. |
| `node roots list [--config <file>] [--json]` | Run on a node: list its root folders. |
| `node roots add <dir> [--config <file>] [--no-restart]` | Run on a node: add a root folder and restart the service. |
| `node roots remove <dir> [--config <file>] [--no-restart]` | Run on a node: remove a root folder and restart the service. |
| `node update [--binary <file>] [--release <tag>]` | Run on a node: update its server binary and restart it. |
| `node sshd install\|check\|remove` | Run on a node as root: install, check or remove the sshd drop-in for the dedicated key file. |

### SSH

| Command | What it does |
|---|---|
| `ssh targets` | Run in a session: list the targets that the instance can ask for. |
| `ssh request <target> [--minutes <n>] [--reason <text>]` | Run in a session: ask the owner for SSH access, wait for the approval, and print the `ssh` command. |
| `sudo [--reason <text>] [--runas <user>] -- <command> [<argument>...]` | Run in a session: ask the owner to approve one command, wait, then run it as root. See [Run one command as root](#run-one-command-as-root). |
| `ssh target add <id> --type <t> --account <user> --node <ids> (--address <host> --identity <file> \| --managed <host id>) [--port <n>] [--key-file <name>] [--fingerprint <f>] [--provisioner] [--no-test]` | Add a target. Needs the `admin` role. |
| `ssh target update <id> --node <id>[,<id>...] [--yes]` | Replace the nodes of a target. With a provisioner, wait for one approval. Needs the `admin` role. |
| `ssh target provisioner <id> --identity <file> [--fingerprint <f>] [--no-test]` | Install the provisioner key on an external target, or install it again. Needs the `admin` role. |
| `ssh slots` | List the unlock methods of the SSH keys: the passkeys and the passphrase. Uses the saved login. |

### Updates

| Command | What it does |
|---|---|
| `update [--release <tag>]` | Update this `claude-rc` binary. |
| `update --all-nodes [--release <tag>] [--json]` | Update every node, then the hub, then this binary. |
| `update --node <id>[,<id>...] [--release <tag>] [--json]` | Update only the named nodes, in that order. |

## Examples

```sh
claude-rc hosts                                  # id, name and status of every host
claude-rc list --host nas                        # instances (--host defaults to local)
claude-rc ls /srv                                # directories you can start in (a lock marks untrusted ones)
claude-rc ls /srv --user alice                   # trust is shown for that user
claude-rc mkdir /srv new-project
claude-rc mkdir /srv alice-project --user alice  # the new folder is owned by alice
claude-rc start /srv/new-project --name demo     # prints the instance id
claude-rc start /srv/new-project --user alice    # run the instance as alice
claude-rc start /srv/new-project --force         # add the folder to trust, then start
claude-rc start /srv/new-project --no-create-session --spawn worktree   # start with chosen settings
claude-rc settings <id>                          # show the settings and what they mean
claude-rc settings <id> --spawn worktree --yes   # change a setting and restart the instance
claude-rc logs <id> --lines 50
claude-rc stop <id>
```

## Trust and the run-as user

If the folder is not trusted for the chosen user, `start` fails. `--force` adds the folder to the `~/.claude.json` of that user and then starts the instance. If the host is too old to accept `--force`, the CLI stops with `The host did not accept --force. Update the hub and the node.`

`--user` needs a node that runs as root in system scope. If the node is too old to know `--user`, the CLI stops with `this host does not support --user. Update the node.` and starts or creates nothing. This applies to `start` and `mkdir`. An empty `--user` is an error. A `--user` other than the default `service_user` needs the `admin` role.

## SSH delegation

SSH delegation lets a session log in to another machine, with the approval of the owner. Read [SSH delegation](ssh-delegation.md) for the setup.

The commands `ssh targets` and `ssh request` run inside a session of an instance that has Allow SSH requests on. They talk to the node of the instance through the socket in `CLAUDE_RC_SSH_CONTROL`. On a Windows node this is a named pipe, and the commands send the token in `CLAUDE_RC_SSH_TOKEN` with each request. They need no login and no hub address, because they do not call the hub. Outside such a session, they print `SSH access is not turned on for this instance`.

```sh
claude-rc ssh targets
claude-rc ssh request slon --minutes 30 --reason "read logs"
```

`ssh request` waits for the owner. A grant lasts 60 minutes by default and 480 minutes at most. The command prints `waiting for approval` first. After the owner approves, it prints the line `approved` and the line `access ends at <time>`. Then it prints the path of the socket, the path of the SSH configuration file and the command `ssh -F <config> <target>`. A request that nobody answers fails after 10 minutes.

On a Linux node, a session often needs no `ssh request`. A plain `ssh <target>` asks for access by itself, when the variable `CLAUDE_RC_SSH_AGENT` is set and the ssh config of the node is in place. Use `ssh request` to give a reason first, on a Windows node, and for an SSH client that is not OpenSSH 8.9 or newer. Read [Access on the first connection](ssh-delegation.md#access-on-the-first-connection).

The command `ssh target add` runs on your own machine, with the saved login. It needs the `admin` role. It has two forms. An external target does not run the launcher, and the command needs `--address` and `--identity`:

```sh
claude-rc ssh target add router --type dropbear --address 192.168.1.1 --account admin --node local --identity ~/.ssh/id_ed25519
```

A managed target runs the launcher as a node of this hub. Use `--managed` with its host id, and no key of your own:

```sh
claude-rc ssh target add slon --managed slon --type linux --account root --node local
```

For a remote host, the address is the host name from its URL. For the host `local`, add `--address` with the LAN address of this machine as the other nodes see it. The hub never derives it from `public_url`.

These flags apply:

- `--type` is `linux`, `windows`, `synology` or `dropbear`.
- `--account` is the account on the target. It has no spaces, quotes, commas or backslashes. It does not start with a dash.
- `--node` lists the host ids of the nodes that can reach the target, separated by commas and with no spaces.
- `--port` is the SSH port. The default is 22.
- `--key-file <name>` sets the file in `~/.ssh` for a managed target of the type `linux` or `synology`. For `linux`, the default is `authorized_keys.claude-rc`. For `synology`, the default is `authorized_keys`. The name starts with `authorized_keys`, for example `authorized_keys2`. Read [SSH delegation](ssh-delegation.md#keys-that-a-job-overwrites).
- `--key-file authorized_keys` keeps the key line of a managed `linux` target in the main file.
- `--fingerprint SHA256:<value>` answers the host key question in advance for an external target.
- `--provisioner` also gives an external target of the type `linux`, `synology` or `dropbear` a provisioner key. Read [The provisioner key](#the-provisioner-key).
- `--no-test` skips the one-minute test grant. With `--provisioner`, it also skips the proof of the provisioner.

When the target has a key file, the command prints `key file: ~/.ssh/<file>` after `target <id> created`. With `--key-file authorized_keys`, and for a `synology` target without `--key-file`, the target has no key file, and the command prints no such line. If the node skipped its sshd check, the command prints a `note:` line after `key installed`.

The command makes the key, pins the host key, installs the key and runs the test. The key needs no unlock, because the hub locks it in the vault at once. The test needs one. If the hub has a passphrase among its unlock methods, you type it in the terminal. Else the command prints a link to the web UI and waits until you unlock there with a passkey. The key of `--identity` stays on your machine and never goes to the hub. If a step fails, the target stays in `draft` on the hub.

To change the nodes of a target, run the command `ssh target update`. It needs the `admin` role:

```sh
claude-rc ssh target update slon --node local,pi
```

The list replaces the old list, and the command prints it. For a managed target, the hub updates the key line on the machine, and the command says so. If that fails, the old list stays and the command exits with an error. A target without a key has no line, and the command says so. For an external target with a provisioner, read the next section. For an external target without one, the command prints the new key line. Replace the old line that ends with `claude-rc:<id>` with it. A `dropbear` target is an exception. Its line has no address limit, so the command says that the line stays the same. Read [Change the nodes of a target](ssh-delegation.md#change-the-nodes-of-a-target).

### Unlock methods

`ssh slots` lists the unlock methods of the hub, one row for each, with its name, its type, the day it was added and the day it was last used:

```sh
claude-rc ssh slots
```

Adding and removing a method happens on the SSH access page, because a passkey needs the browser. On a hub that still keeps its keys in `keys.json`, the command says how to move them to the vault. Read [Unlock methods](ssh-delegation.md#unlock-methods).

### The provisioner key

An external target can have a provisioner key. The hub uses it to change the key line on the machine after you approve. Read [The provisioner key](ssh-delegation.md#the-provisioner-key) for what it is and what it can do.

To give a new external target a provisioner, add `--provisioner` to `ssh target add`. The target needs the type `linux`, `synology` or `dropbear`. The command refuses the flag for `windows` and for a managed target.

```sh
claude-rc ssh target add slon --type linux --address 192.168.1.50 --account root --node local --identity ~/.ssh/id_ed25519 --provisioner
```

To give a target that exists a provisioner, or to repair one, run `ssh target provisioner`:

```sh
claude-rc ssh target provisioner slon --identity ~/.ssh/id_ed25519
```

- The command needs a pinned host key. `--fingerprint SHA256:<value>` checks that value against the pinned key.
- The key of `--identity` stays on your machine.
- The command replaces an existing provisioner key. Making the key needs no unlock.
- If a step fails, the output names the command that repairs it.
- The command also repairs a provisioner after a change of the source address of the node `local`.
- `--no-test` skips the proof. The proof is a maintenance grant that you approve.

After you add a provisioner, `ssh target update` does not print a key line. Instead, it waits for your approval:

```sh
claude-rc ssh target update slon --node local,pi
```

- For a passphrase, the command asks for it and approves the request.
- For a passkey, the command prints a link. Approve on the page. The command polls until the request ends and prints the result. It stops waiting after 10 minutes.
- If the new list shares no address with the old list, the hub asks for agreement. Add `--yes` to agree.
- If the run fails, the hub restores the old list on the machine. The command exits with an error.
- After a change of a `dropbear` target, the command says that the key line stays the same.
- If you deny the request or it expires, nothing changes.
- The command can stop before the end, for example after a wrong passphrase or after 10 minutes. Then the request still waits on the hub. Approve or deny it on the page.

The CLI has no retire command. Retire a target with a provisioner on the web page.

## Run one command as root

The command `sudo` asks the owner to approve one command and then runs it as root. It runs inside a session of an instance that has Allow sudo requests on. It works on Linux and Windows nodes. It needs no login and no hub address. It talks to the node through the control channel in `CLAUDE_RC_SSH_CONTROL`: a socket on Linux, or a named pipe and the token in `CLAUDE_RC_SSH_TOKEN` on Windows. Read [Sudo approval](sudo-approval.md) for the setup and the design.

On a Windows node, the command runs as SYSTEM in the `System32` folder, through the elevate service. `--runas` and `--script` are not supported there and exit with code 2. Name the program instead, for example `cmd.exe /c` or `powershell -NoProfile -Command`. The output of the command goes straight to the output of `claude-rc sudo`, which must be a file or a pipe, not a console. Stdin is closed.

```sh
claude-rc sudo --reason "restart the web server" -- systemctl restart nginx
claude-rc sudo --runas postgres -- psql -c "select 1"
claude-rc sudo --reason "rotate the logs" --script ./rotate.sh
```

Put `--` before the command. Everything after it is the command and its arguments, so flags there go to the command. `--reason` shows a short text to the owner. `--runas` runs the command as another user instead of root. That user must be in the run-as list of the node, which `elevate install --runas` sets.

`--script <file>` replaces `-- <command>`. The command reads the file and asks to run `/bin/bash -c '<the whole text>'`. So the owner reads every line of the script on the approval page, and the node runs exactly that text. A later change to the file has no effect. The file must be UTF-8 text without a NUL byte. Never ask to run a script file by its name, such as `-- /bin/bash ./rotate.sh`: the owner would see only the name.

The whole request, with the command or the script and the folder, can be at most 5632 bytes (5.5 KiB). The request travels in the address of the approval page, and authentik accepts that page only by GET. A test found the limit of an owner who is not signed in to authentik yet at about 5900 bytes. Split a longer job into steps.

On the approval page, an argument with a line break or with more than 256 bytes shows as a block of numbered lines. The block shows its number of lines, its size and its SHA-256. A character outside printable ASCII shows as a marked escape, such as `‮`, so a line reads as it runs. The command line names the block as `argument 3, below`.

The command works in these steps:

1. It asks the helper `/usr/local/libexec/claude-rc-elevate` to build a request for the command.
2. It checks with `sudo -n -l` that the sudoers file lets this user run the helper without a password. If not, it stops before the owner sees anything.
3. It sends the request to the node and prints `waiting for approval: <link>` on stderr.
4. The owner opens the link and approves or denies.
5. It checks that the ticket from the node is for this request. Then it runs the command through `sudo -n` and the helper. The command uses the output of `claude-rc sudo`. It gets no input, because the helper connects stdin to `/dev/null`. The exit code of `claude-rc sudo` is the exit code of the command.

All messages from `claude-rc sudo` itself go to stderr, so stdout holds only the output of the command. A refusal prints the reason and exits with code 1. Examples are `the owner refused` and `the request expired`. A refusal of the helper after the approval also exits with code 1. A wrong call exits with code 2 and prints the usage. If the helper file is missing, the command prints `sudo requests are not set up on this node`. In a session that has no `CLAUDE_RC_SSH_CONTROL` variable, it prints `this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. ...`. The instance has Allow sudo requests off, or it started before you turned the setting on, so restart it. If the node answers that the setting is off, the command prints `sudo requests are off for this instance`. If the sudoers file has no line for the user, it prints `this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user <name>`. The skill `sudo-access` lists every message.

On a node that accepts device tickets, the owner can approve with a device instead of the authentik page. The link then opens Access requests. Read [Signers](sudo-approval.md#signers).

### A software signer for tests

`scripts/dev/sudo-device-sign.ts` stands in for a phone. It is for tests only, and it is not part of a release. Its key is a P-256 private key in a file, so it gives none of the hardware proof of a phone. Anyone who can read the file can approve. The script prints this warning once.

Run it with Bun from a checkout:

```sh
bun scripts/dev/sudo-device-sign.ts keygen device.jwk
bun scripts/dev/sudo-device-sign.ts add --key device.jwk --hub https://rc.example.com --name "Test key"
bun scripts/dev/sudo-device-sign.ts sign --key device.jwk --hub https://rc.example.com --request <id> --approver <name>
bun scripts/dev/sudo-device-sign.ts sign-change --key device.jwk --hub https://rc.example.com --change <id> --approver <name>
```

- `keygen <file>` writes a new private key to the file, with mode 600. It refuses a file that exists. It also writes the public JWK to `<file>.pub.json` (mode 644, and it refuses to overwrite). It prints the public JWK, the path of that file, the full fingerprint and the short fingerprint. Give the public file to `elevate install --device-key`, or enroll it on the hub with `add`.
- `add` sends the public key of the file to the hub with `POST /cli/api/sudo/devices`. The file can be the private key or the `.pub.json` file. The script sends only `crv`, `kty`, `x` and `y`, never `d`. `--name` is the device name. `--approver` is optional: the hub uses the name of your login when it is missing. The script prints the change id, the short fingerprint and the next step. It stops with an error when the fingerprint of the hub does not match the key. Approve the change in authentik, or run `sign-change` with a device that the nodes already trust.
- `sign` reads the request from `GET /cli/api/sudo/requests`, signs a device ticket for it and sends the ticket to the hub.
- `sign-change` does the same for a device change. It reads the change from `GET /cli/api/sudo/devices`.
- `--approver` must be the approver of the device on the node. Otherwise the helper refuses the ticket.
- `add`, `sign` and `sign-change` use the saved login of `claude-rc` for the hub. Run `claude-rc login` first. The login needs the `admin` role.

## Instance settings

An instance is one `claude remote-control` server for one folder. Two settings control how that server starts.

- `createSession` is on by default. When it is on, the server makes one empty session at start. After a crash or a
  restart, it brings back its recorded sessions. When it is off, the server starts with no session and makes one
  when a client asks. A server with this setting off restarts only if its folder has no recoverable session.
  Otherwise it refuses with `This folder is already served by a terminal claude remote-control`. So crash recovery
  does not work with it off.
- `spawnMode` is `same-dir` by default. In that mode, every session works in the same folder, so two sessions can
  change the same files. In `worktree` mode, each new session gets its own git worktree (a separate checkout of the
  same repository). The first session stays in the folder. The folder must be a git repository.

The settings are stored in different places. On Linux they are in the `ExecStart` line of the unit file. On
Windows they are in the instance record in `instances.json`, as the fields `createSession` and `spawnMode`. The
default for new instances comes from `instance.claude_rc_args` in the node config. Its built-in value is
`["--spawn","same-dir"]`. The node also reports these defaults on its help route.

Set them when you start an instance, or change them later:

```sh
claude-rc start <path> [--create-session|--no-create-session] [--spawn same-dir|worktree]
claude-rc clone <repo> <parent> [--create-session|--no-create-session] [--spawn same-dir|worktree]
claude-rc settings <id>                                   # show the current settings and their meaning
claude-rc settings <id> [--create-session|--no-create-session] [--spawn same-dir|worktree] [--yes]
```

The `list` command shows the settings in a SETTINGS column. In the web UI, the start form has a Settings part.
Each instance has a Settings action. Its dialog warns that applying the change restarts the server of a running folder, and that a paused folder only saves it. The change starts when you press Apply.

A change restarts a running instance. The node waits up to 20 seconds for the new server. If the server exits with code
69 (the "already served" refusal) or does not stay up, the node puts the old settings back. You then see the reason:
HTTP status 409 with `settings_refused` or `settings_failed`. The Windows node does the same work in its supervisor
loop. It has no pause.

On Linux, a change on a paused instance is only saved. The answer then has `applied: false`. The new settings start
when you resume the instance, and nothing checks them before then. If the server cannot start with the new settings,
it fails at the resume. The node does not put the old settings back then.

If the answer of a change does not come back (no connection, or HTTP status 502 from the hub), the change can still
run on the node. Look at the instance list before you try again.

When you give a settings flag to `start` or `clone`, the client first asks the node for its settings help. If the
node or the hub is too old, the client stops with an error and starts nothing.

After this version, an old Windows record without settings starts with the current default list of the node. An old
Linux unit keeps the flags that its unit file has.

Only one change runs for each instance at a time. A change needs the `write` role, and the hub writes an audit line
for each one. If a node is too old to have the settings route, the web page shows no settings controls for it.

## Clone a repository

```sh
claude-rc clone <repo> <parent> [--user <u>] [--name <n>] [--force]   # clone, then start, then print the instance id
claude-rc repos [--user <u>]                                          # your GitHub repos, grouped by owner
claude-rc gh-login [--user <u>]                                       # sign in to GitHub on the node
```

All three accept `--host <id>`. `clone` clones into a new folder in `<parent>` and then starts an instance in it. `--name`, `--user` and `--force` work as they do for `start`. If the start fails, the CLI prints the path of the cloned folder.

- If no GitHub login exists, `repos` stops with `GitHub login required. Run "claude-rc gh-login"`.
- `gh-login` prints `Open <url> and enter the code <code>`, waits, and prints `signed in`.
- If the node is too old to clone, or is a Windows node, the CLI stops with `this host cannot clone. Update the node.`

The rules for the repo argument, the requirements on each machine and the limits are in [Clone a GitHub repository](web-ui.md#clone-a-github-repository).

## Add a node

Start the node first. It logs `node certificate fingerprint sha256:<hex>` at every start.

```sh
claude-rc host add nas --url https://10.0.0.5:8443 --name NAS
claude-rc host add pi  --url https://pi.internal:8443 --server-name pi.internal
claude-rc host rename nas "Garage NAS"   # the display name; the id stays
claude-rc host remove nas
```

1. The hub connects to the node only to read its certificate. It sends no data and no credential.
2. The CLI shows the certificate and asks you to type the fingerprint that the node printed in its own log. This
   is the only protection for the first connection, so compare it with the node's log and not with the screen.
   Scripts can pass `--fingerprint sha256:<hex>`.
3. The hub reads the certificate again, requires the same fingerprint, and pins the certificate that it read
   itself. Then it calls the node with a signed proof for that certificate. If that call fails, nothing is saved.
   `--force` saves the host anyway.

Added hosts always use `hub_key`. The node must already trust the hub key. The hub needs no `[hub_auth]`
table. No secret passes through the CLI.
The hub keeps these hosts in `state_dir` (default `/var/lib/claude-rc-launcher`): `managed-hosts.json` and
`pins/<id>.pem`. **The hub owns those files. Do not edit them by hand.** The hub does not re-read them while it
runs, and it overwrites them on the next change. Hosts that you write by hand, and hosts that use a shared
secret, belong in `config.toml`. Those hosts show `source: config` and cannot be removed with the CLI. A new
managed host works at once, without a restart.

## Set up a node with one command

On the machine that should become a node, with the CLI installed (a release asset, see above):

```sh
claude-rc node setup --hub https://rc.example.com --listen 192.168.1.111 --name nas \
  --service-user dev --roots /home/dev/projects
```

It signs you in first if you are not signed in, and then runs these steps. Nothing on the machine changes until the
first four have succeeded.

1. It checks the machine: Linux with `systemctl`, `--listen` is an address of this machine, the service user exists,
   and no node is installed yet (`--force` replaces one and keeps the old files as `.bak`).
2. It asks the hub for its public keys and writes them as `[[node_auth.hub_key]]` rows.
3. It downloads `claude-rc-launcher-linux-<x64|arm64>` from the latest release (`--release v0.1.0` picks another one)
   and checks it against `SHA256SUMS`. `--binary <file>` installs a file you already have.
4. It writes `/etc/claude-rc-launcher/config.toml`, the systemd unit and the binary, through `sudo`. You run the
   command as yourself and sudo asks for your password. Then it installs the sshd drop-in. Read
   [The sshd drop-in](#the-sshd-drop-in).
5. It starts the service and waits up to 30 seconds for the node to answer over its own certificate. If it does not,
   it prints the last log lines and stops.
6. It reads the fingerprint from the node's own `node-cert.pem` and registers the node with the hub. The hub reads the
   certificate itself, requires the same fingerprint, tests the node with a signed proof and saves the host.
   Nobody types a fingerprint, because it comes from a file on the machine where you are signed in.

If registration fails, the node stays installed and running, and the message gives the `claude-rc host add ...` command
that retries it. `--id` sets the host id (default: the `--name`, in lower case). `--port` (default 8443), `--names`,
`--url` and `--roots` work as in `node config`. With `--service-user`, instances run as that user, and `claude` must be
installed for that user; the command only warns when it is missing.
`node setup` also adds the host of `--url` to the certificate names. With a wildcard `--listen`, `--url` alone is enough,
and `--names` is optional.

The command does not change a firewall.

### Sudo approval on a new node

Add `--sudo` to set up the sudo files of [sudo approval](security.md#sudo-approval) on the node. Use the values that the authentik setup on the hub printed:

```sh
claude-rc node setup --hub https://rc.example.com --listen 192.168.1.111 --name nas \
  --sudo --sudo-issuer https://auth.example.com/application/o/claude-rc-sudo/ --sudo-client-id <client id> \
  --sudo-user dev --sudo-approver alex --sudo-key-fingerprint <hex>
```

- With authentik, `--sudo` needs `--sudo-issuer`, `--sudo-client-id`, at least one `--sudo-user`, at least one `--sudo-approver`, and one of `--sudo-key-fingerprint` and `--sudo-key-file`. A missing value stops the command before anything changes. A `--sudo-*` flag without `--sudo` also stops it.
- `--sudo-user` and `--sudo-approver` can be repeated.
- `--sudo-device-key <file>`, `--sudo-device-fingerprint <hex>` and `--sudo-device-name <text>` pin a device as a signer. They pass to `elevate install` as `--device-key`, `--device-fingerprint` and `--device-name`. Repeat the group for each device: the nth fingerprint and name belong to the nth key. Each key needs its full fingerprint, because the install asks no question here. Give a name for each key or for none.
- With a device and none of the authentik flags, the node has devices only. Then `--sudo` needs only `--sudo-user` and the device flags. Read [Signers](sudo-approval.md#signers).
- `--sudo-fix-sudoers` passes `--fix-sudoers` to `elevate install`. If `/etc/sudoers` does not read `/etc/sudoers.d`, the install then adds the include line and keeps a backup. Without it, the install stops on such a machine. See [The sudo node files](install.md#the-sudo-node-files).
- Add `--interactive` to answer questions instead. The command asks `Set up sudo approval on this node? [y/N]`. After a yes, it asks for the issuer, the client id, the session users, the approvers and the key fingerprint. Empty fingerprint means it asks for a key file. Then it asks whether the install may add the include line of `/etc/sudoers.d`. A flag that you gave is not asked again. Without a terminal, the command stops with `--interactive needs a terminal`.
- The command runs `sudo timeout -k 5 60 /usr/local/bin/claude-rc-launcher elevate install ...` after the sshd drop-in and before it starts the service. The flags pass through unchanged.
- If this step fails, the command prints a warning that ends with `Run later: sudo /usr/local/bin/claude-rc-launcher elevate install ...` and goes on. An older launcher binary has no `elevate` command, so the time limit stops it. If the machine has no `timeout` command, the command skips the step and warns.

A node with one device and no authentik:

```sh
claude-rc node setup --hub https://rc.example.com --listen 192.168.1.111 --name nas \
  --sudo --sudo-user dev \
  --sudo-device-key pixel.jwk --sudo-device-fingerprint <64 hex characters> --sudo-device-name "Pixel 9"
```

## The sshd drop-in

An sshd drop-in is a file that sshd reads as a part of its configuration. A key file is the file in `~/.ssh` that holds the key line of a target. A managed Linux target keeps its key line in the key file `~/.ssh/authorized_keys.claude-rc`. sshd reads that file only after the sshd drop-in `/etc/ssh/sshd_config.d/49-claude-rc.conf` adds it to the `AuthorizedKeysFile` list. Read [SSH delegation](ssh-delegation.md#way-1-the-dedicated-key-file).

`node setup` installs the drop-in after it writes the binary. It runs `sudo timeout -k 5 20 /usr/local/bin/claude-rc-launcher sshd-dropin install`. The launcher prints the result, and `node setup` shows it.

- To skip this step, add `--no-sshd`. The command prints `skipped the sshd drop-in (--no-sshd)`.
- If the step fails, the command prints a warning and goes on. The reason is on the line above the warning.
- If the step does not end within 20 seconds, the command stops it and warns. An older launcher binary has no `sshd-dropin` command, so it starts the server instead.
- If the machine has no `timeout` command, the command skips the step and warns.

Each warning ends with `Run later: sudo claude-rc node sshd install`.

To manage the drop-in later, run one of these commands on the node. They need root, and they need no login:

```sh
sudo claude-rc node sshd check
sudo claude-rc node sshd install
sudo claude-rc node sshd remove
```

The launcher binary has the same command as `claude-rc-launcher sshd-dropin install|check|remove`. If `claude-rc` is not on the path of sudo, use the launcher:

```sh
sudo /usr/local/bin/claude-rc-launcher sshd-dropin install
```

The texts below show the `claude-rc node sshd` form. The launcher form names `claude-rc-launcher sshd-dropin` in its texts.

`check` prints one of these lines to stdout:

```text
sshd reads .ssh/authorized_keys.claude-rc (AuthorizedKeysFile <list>)
sshd does not read .ssh/authorized_keys.claude-rc. Run: sudo claude-rc node sshd install
```

`install` prints one of these lines, and after a write it also prints the reload state:

```text
sshd reads .ssh/authorized_keys.claude-rc already. No change.
installed /etc/ssh/sshd_config.d/49-claude-rc.conf: AuthorizedKeysFile <list>
sshd was reloaded.
```

`remove` prints `no drop-in to remove`, or `removed /etc/ssh/sshd_config.d/49-claude-rc.conf` and the reload state.

If the reload fails, the command prints `sshd was not reloaded` with the error of `systemctl`. It prints this line in place of `sshd was reloaded.`

The exit codes are these:

- 0: the work is done, or `check` found that sshd reads the file.
- 1: an error, or `check` found that sshd does not read the file. An error text goes to stderr.
- 2: a wrong word. The command prints the usage.

`claude-rc node sshd` also exits with 2 for an extra word. It exits with 1 for a flag other than `--help`. The output is plain text only, so `--json` exits with 1 too. The launcher form ignores an extra word.

The command works on Linux only. On another system, it prints `the sshd drop-in works on Linux only` and exits with 1. Without root, it prints `the sshd drop-in needs root. Run: sudo claude-rc node sshd <word>`. `claude-rc update` and `node update` do not install the drop-in. On a node from before this release, run `sudo claude-rc node sshd install` once.

## Write a node's configuration

On the node machine, install the CLI, run `claude-rc login --hub <url>`, and let the hub fill in the part of the
node's `config.toml` that identifies the hub:

```sh
claude-rc node config --listen 10.0.0.9 --names pi.internal,10.0.0.9 --name pi --roots /home/pi/projects
sudo deploy/install-binary.sh --service --node   # installs the unit and starts the service: the file has no placeholders
```

`--listen` is the private address that the node binds. `--names` are the DNS names and IP addresses **of this node**
that the hub will use in `--url`, because they go into the node's certificate. Separate them with commas and no
spaces (a space splits the argument, and the command then refuses the stray part). If `--listen` is an IP address, it
is added to the names for you, so `--names` is then optional. `--port` defaults to 8443. `--name` and `--roots` are
optional. The command writes `/etc/claude-rc-launcher/config.toml` itself and prints one line, `wrote <path>`.
`--output <file>` writes somewhere else, and `--output -` prints the file on stdout. If the file already exists the
command stops. `--force` replaces it and keeps the old file as `<file>.bak`. If you are not root and the directory is
not writable, the command writes the file through `sudo`, so sudo asks for your password. Do not run the whole command
with `sudo`, because then it looks for your login in root's home directory.

The hub supplies the `[[node_auth.hub_key]]` rows. Each row holds the `public_key` of the hub. The hub needs no
identity provider setup for this. The route is `GET /cli/api/node-enrollment`. It returns
`{ "hub_keys": [{ "public_key": "..." }] }`. A node that uses a shared secret does not need this command.

## Change the roots of a node

The roots are the folders where a node lets you start instances. They are the `instance.roots` list in the node's
`config.toml`. Run these commands on the node machine. They need no login and they do not call the hub:

```sh
claude-rc node roots list
claude-rc node roots add /srv/projects
claude-rc node roots remove /srv/projects
```

`list` prints one root per line. If the file has no `roots` key, the node uses the home folder of its service user, and
`list` marks that folder with `(default)`. `--json` prints the roots as a JSON array.

`add` and `remove` change the file and then restart the service. If you are not root, they use `sudo`, so sudo asks for
your password. The command keeps the old file as `<file>.bak`. It reads the whole file and writes it again, so
comments in the file are lost. After the restart, the command waits until the service is active, and it prints the
log lines if the service is not. Instances run as separate services, so a restart of the node should not stop them.
This was not tested on a real systemd host, so check your instances after the first restart.

If the file has no `roots` key, the first `add` keeps the default home folder as the first root and prints a line
about it. Without that, the node would lose its home folder as a root. `remove` can drop that folder later. `remove`
refuses to remove the last root, because the node needs at least one. `add` warns when the folder does not exist on
this machine, and still adds it. A folder must be an absolute path without `..`.

The default file is `/etc/claude-rc-launcher/config.toml`. `--config <file>` uses another file. `--no-restart` changes
the file and does not restart the service. Then you must run `sudo systemctl restart claude-rc-launcher` yourself.

## Update a node's binary

To update only the server binary of a node, run this on the node machine:

```sh
claude-rc node update [--binary <file>] [--release <tag>]
```

The command needs no login and sends nothing to the hub. It does not change the config, the unit, the certificate or
the registration. If the node is not installed yet, it stops and tells you to run `claude-rc node setup` first.

It gets the binary in the same way as `node setup`. Without flags, it downloads the latest release and checks it
against `SHA256SUMS`. `--release <tag>` picks another release. `--binary <file>` installs a file you already have.
You cannot use `--binary` and `--release` together.

If the new binary is the same as the installed one, the command prints `already up to date` and restarts nothing.
If it is different, the command keeps the old binary as `/usr/local/bin/claude-rc-launcher.prev`, installs the new
one through `sudo` and restarts the service. It then waits up to 30 seconds for the service to stay active.

On the authentik host, the new agent also installs the authentik blueprint of its release, about 2 minutes after the
restart. Read [The authentik blueprint](updates.md#the-authentik-blueprint).

If the service does not become active and stay active, the command puts the `.prev` binary back, restarts the service
and prints the last 15 log lines. It then stops with an error.

A later successful update overwrites `.prev` with the binary that was installed before it. After a rollback the `.prev`
file is gone, because the command moved it back. If the command cannot restore the old binary, it says so, tells you
that the new binary is still installed and prints the commands to restore it by hand.

## Update the client

To update the `claude-rc` program itself, run this on any machine that has the compiled binary:

```sh
claude-rc update [--release <tag>]
```

The command works on Linux and macOS. On Windows, download the new `claude-rc-windows-x64.exe` from the release page
by hand. `install-cli.sh` is still the way to install the client the first time.

The command needs no login and sends nothing to the hub. It changes no other file, so your saved login and your
configuration stay as they are. If you run `claude-rc` from source, the command stops and tells you so.

Without flags, it downloads the latest release for this platform and makes sure that the file matches `SHA256SUMS`.
`--release <tag>` picks another release. If the checksum does not match, the command installs nothing.

If the new binary is the same as the running one, the command prints `claude-rc is already up to date` and changes
nothing. If it is different, the command copies the running binary to `<path>.prev` and replaces it. It uses `sudo`
only when your user cannot write to the directory of the binary.

It then runs the new binary with `--version`. If that fails, the command puts `<path>.prev` back and stops with an
error. If it cannot restore the old binary, it says so and prints the `mv -f <path>.prev <path>` command to run by hand.

A later successful update overwrites `.prev` with the binary that was installed before it.

## Update every machine with one command

To update the service and the client on every machine, run this from your own machine after you sign in:

```sh
claude-rc update --all-nodes [--release <tag>] [--json]
```

A node is a machine that runs the launcher service for the hub. The command asks the hub to update each node, so no
ssh is needed. `--release <tag>` applies to every machine. `--binary` is an error here, because each machine downloads
its own build from the release.

The command updates the machines in this order. First come the nodes, one after the other. Then comes the hub, which
is the machine named `local`. The hub restarts, and the command waits for it to answer again. The last step is the
client copy that runs the command. One failed machine does not stop the others. The nodes come first because the hub
watches each node through its event route. A node without that route shows as `error (bad response)` until you update
it.

To update only some nodes, name them with `--node`:

```sh
claude-rc update --node nas,pi --release v1.2.3
```

The command updates the named nodes in the order given, to the release tag or to the latest release. It does not update
the hub, the other nodes or this client. `--node` and `--all-nodes` cannot be used together. `--binary` is an error here
too. The command stops before it updates anything when an id is unknown, is named twice or is `local`. The hub updates
itself only through `--all-nodes`. An offline node is skipped, and the exit code follows the same rules as for
`--all-nodes`. With `--json`, the rows hold only the named nodes.

While the command runs, it shows the live output of each update. Each line starts with the machine name, as in
`[a] downloading`. The lines come from the hub, in the order it receives them. The command prints only the lines of
the machine it is updating at that moment. Lines of an earlier update, of a machine that is not next, or of an
update that someone started from the web page do not appear. A node can send any text, so the command replaces
control characters, direction marks and zero-width characters with `?` and cuts each line at 500 characters. With
`--json`, these lines go to standard error and the rows stay on standard output. If the stream cannot be opened, the
command shows no lines and still updates every machine. When the hub restarts for its own update, the command opens
the stream again for up to 90 seconds, so the last lines still appear. A problem with the stream never changes the
result or the exit code.

On each machine, the service checks the download against `SHA256SUMS`, keeps the old binary as `.prev` and restarts. A
watchdog (a small script outside the service) puts the old binary back if the new one does not stay active.

The command prints one table row for each machine. The columns are `MACHINE`, `BEFORE`, `AFTER`, `CLIENTS` and
`STATUS`. The last row is the client that ran the command. With `--json`, the command prints the rows as JSON on
standard output. The live lines go to standard error. The `STATUS` column has one of these values:

- `updated`: the machine now runs a new version. The row appears when the new version first answers. The watchdog can still roll back during the next 30 seconds, so run `claude-rc hosts` or check again if in doubt.
- `up-to-date`: the machine already ran the release.
- `skipped (offline: <reason>)`: the hub could not reach the machine, for example `skipped (offline: unreachable)` or `skipped (offline: timeout)`.
- `skipped (error: <message>)`: the hub reached the machine, but it reported an error.
- `failed (<reason>)`: a step failed, and the reason names it. If the reason names a client copy, or the call timed out, the machine can already run the new version. On a slow link each update downloads two binaries and can hit the 180 second limit between hub and node.
- `rolled back`: the machine answers with the old version. The watchdog probably restored the old binary. The row also appears when the restart did not happen and the old process still answers.
- `no answer`: the machine did not answer within 90 seconds, and the version is not known.
- `cannot update remotely (node too old: run claude-rc node update on it once)`: the node is too old for this feature.

If a row shows `rolled back` or `no answer`, the command prints a hint to read `journalctl -u claude-rc-launcher` on that
machine. The hint appears in table mode only, not with `--json`. The exit code is 0 if every row is `updated` or `up-to-date`. Otherwise it is 1, and the error says how many
machines were not updated. You can run the command again. A machine that is current shows `up-to-date`.

Each machine can also have client copies of `claude-rc`. The service looks for them in these places:

- The first `claude-rc` on the `PATH` of the service.
- `~/.local/bin/claude-rc` of the service user.
- `~/.local/bin/claude-rc` of root.

The service updates every copy it finds, and each file once. If the service rolls back, client copies that were already updated stay on the new version. The `CLIENTS` column shows the path of each copy and its
result. If it finds no copy, that is not an error. If the service is current but a client copy is old, only the client
is updated and the service is not restarted. If any client copy fails, the row is not OK and the exit code is 1.

Keep these limits in mind:

- A node older than the first release with this feature cannot be updated remotely. Run `claude-rc node update` on it once.
- Some releases change the protocol between the hub and the nodes. The hub-proof release did this. After such a
  release, the hub cannot reach the nodes that it updated first. Roll such a release out by hand.
- If a machine does not answer within 90 seconds, the update can be rolled back. Read `journalctl -u claude-rc-launcher`
  on that machine.
- An update needs the `admin` role.
- The update call can take up to about 190 seconds. A reverse proxy in front of the hub can cut the connection with its
  own idle limit. For example, the nginx `proxy_read_timeout` is 60 seconds by default. Raise that limit for the hub.
- If you run the CLI from source and not from the installed binary, the client row shows `failed` and the exit code is 1.
