# Install

This page covers the Linux hub, the Windows node and the version of a binary. To install a Linux node, read [Multiple hosts](multi-host.md) or use [`claude-rc node setup`](cli.md#set-up-a-node-with-one-command).

You need these things before you start:

- A Linux host with systemd. The hub runs only on Linux.
- Claude Code (`claude`) installed and signed in for the user that runs the instances (`instance.service_user`, `root` by default).
- An OIDC identity provider, or a reverse proxy that sends a signed JWT. Read [Authentication](authentication.md).
- A reverse proxy that terminates TLS. Read [Reverse proxy](reverse-proxy.md).

To try the launcher first, you can skip the last two: `sudo deploy/install-binary.sh --service --trusted-network <binary>` sets up a hub without login that admits only this machine and your Tailscale network. Read [Trusted network](authentication.md#trusted-network).

## Linux hub

The compiled binary embeds the web UI, so the server needs no JavaScript runtime (no Node.js, no
Bun). `claude` must be installed for `instance.service_user`. Choose one way to get the binary:

### A. Prebuilt release (recommended)

Linux x64 and arm64 binaries are attached to each
[GitHub release](https://github.com/kbirger/claude-rc-launcher/releases).

```sh
ARCH=$(uname -m | sed -e 's/x86_64/x64/' -e 's/aarch64/arm64/')
BASE=https://github.com/kbirger/claude-rc-launcher/releases/latest/download
curl -fsSLO "$BASE/claude-rc-launcher-linux-$ARCH" -O "$BASE/SHA256SUMS"
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 755 "claude-rc-launcher-linux-$ARCH" /usr/local/bin/claude-rc-launcher
```

(From a clone you can instead run `sudo deploy/install-binary.sh claude-rc-launcher-linux-$ARCH`.)

### B. Build from source

Needs only [Bun](https://bun.sh); `install.sh` installs the pinned version
(`.bun-version`) into `~/.bun` if it is missing, then the dependencies.

```sh
git clone https://github.com/kbirger/claude-rc-launcher && cd claude-rc-launcher
./install.sh --build               # produces dist/claude-rc-launcher
sudo deploy/install-binary.sh      # copies it to /usr/local/bin, restarts the service if running
```

`install-binary.sh` **copies** the binary to `$PREFIX/bin` (default `/usr/local`, the standard
place for locally installed software) and replaces it atomically, so upgrading a running service is
safe. It deliberately does not symlink into `dist/`: the service runs as root and must not execute
a file in a build directory that others can write to, and a symlink breaks when the checkout is
cleaned or moved.

### Set up the service

The quickest way, from a clone (fetch it at the same tag if you used option A):

```sh
sudo deploy/install-binary.sh --service [path/to/binary]
```

This installs the systemd unit and creates `/etc/claude-rc-launcher/config.toml` (mode 644, no
secrets) plus `session.secret` (mode 600, freshly generated). It never modifies existing files or
overwrites a unit you have edited. It only enables and starts the service once `config.toml` has no
placeholders left and `oidc-client.secret` exists. Otherwise it tells you what to fill in, with the number and
text of each line that still has a placeholder (`example.com` or `replace-with-...`). Edit the files and run the same command again. (`CONFIG_DIR` overrides the directory.) Add `--node` to set the host
up as a node instead (see [Multiple hosts](multi-host.md)).

Or do it by hand:

```sh
sudo install -d /etc/claude-rc-launcher
sudo install -m 644 deploy/config.example.toml /etc/claude-rc-launcher/config.toml
sudo sh -c 'umask 077; openssl rand -hex 32 > /etc/claude-rc-launcher/session.secret'
sudo sh -c 'umask 077; cat > /etc/claude-rc-launcher/oidc-client.secret'   # paste the secret, Ctrl-D
sudoedit /etc/claude-rc-launcher/config.toml
sudo install -m 644 deploy/claude-rc-launcher.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now claude-rc-launcher
curl http://127.0.0.1:8080/healthz   # {"ok":true}
```

When the service runs, sign in at `public_url`. If you use the [authentik setup script](authentication.md#authentik-setup-script), run it before you start the service, because it writes the OIDC values into `config.toml` for you.

### The sshd drop-in

An sshd drop-in is a file in `/etc/ssh/sshd_config.d` that sshd reads as a part of its configuration. A managed Linux target keeps its key line in the key file `~/.ssh/authorized_keys.claude-rc`. The drop-in `/etc/ssh/sshd_config.d/49-claude-rc.conf` makes sshd read that file. Read [SSH delegation](ssh-delegation.md#way-1-the-dedicated-key-file).

On Linux, `install-binary.sh --service` installs the drop-in, for a hub and for a node. The hub needs it too, because the host `local` can be a managed target. The step runs after `systemctl daemon-reload`:

```sh
timeout -k 5 20 /usr/local/bin/claude-rc-launcher sshd-dropin install
```

- To skip the step, add `--no-sshd`. The script prints `Skipped the sshd drop-in (--no-sshd)`. Without `--service`, the script refuses `--no-sshd` and exits with 2.
- If the step fails, the script prints a warning and goes on. The reason is on the line above the warning. The warning ends with `Run later: sudo /usr/local/bin/claude-rc-launcher sshd-dropin install`.
- If the machine has no sshd, the step fails at each run. Add `--no-sshd` to stop the warning.
- If the step does not end within 20 seconds, `timeout` stops it, and the script warns and goes on.
- If the machine has no `timeout` command, the script skips the step and warns.
- With `SKIP_SYSTEMCTL=1`, the script prints `Would install the sshd drop-in: <binary> sshd-dropin install`. It does not run the drop-in step. It still installs the binary and the files.

sshd prints the `AuthorizedKeysFile` list without quotes. So the install cannot repeat a path that has a space. Before the first run, check the list with `sudo sshd -T | grep -i authorizedkeysfile`. If a path in the list has a space, add `--no-sshd`, and write the drop-in by hand. Read [SSH delegation](ssh-delegation.md#way-1-the-dedicated-key-file).

The time limit is for an old launcher binary. A binary from before this release has no `sshd-dropin` command. It ignores the word, loads its configuration and starts the server in the foreground. The time limit stops it, so the install does not hang. The variable `SSHD_DROPIN_TIMEOUT` changes the limit in seconds. It is a switch for tests.

`claude-rc node setup` installs the drop-in in the same way, and it has the same `--no-sshd` switch. Read [Command-line client](cli.md#the-sshd-drop-in).

An update of the binary does not install the drop-in. On a hub or a node from before this release, run this command once:

```sh
sudo claude-rc-launcher sshd-dropin install
```

### The sudo node files

Sudo approval lets a session run one command as root after the owner approves that exact command on the phone. Read [Sudo approval](security.md#sudo-approval) for the guarantee and the limits. A node needs four files for it. All belong to root:

- `/usr/local/libexec/claude-rc-elevate` (mode 755) is the helper. It is a small Go program that sudo starts.
- `/etc/claude-rc/elevate.json` (mode 644) holds the node name, the signers, the run-as users and the fixed `PATH`. The signers are the authentik values (the issuer, the client id, the public key of the sudo application and the approvers), the device keys, or both. It holds no secret. Read [Signers](sudo-approval.md#signers).
- `/var/lib/claude-rc-elevate/` (mode 700) holds the list of used numbers.
- `/etc/sudoers.d/claude-rc-elevate` (mode 440) has one line for each session user.

The helper refuses a program or a folder if a user other than root can write it or any folder above it. On a host where `/usr/local` is group-writable (for example `root:staff` with mode 2775 on older Debian), the helper therefore refuses every program under `/usr/local`. Change the mode of the folder, or use a program under `/usr` or `/bin`.

The launcher writes them with one command. Run it as root:

```sh
sudo claude-rc-launcher elevate install \
  --issuer https://auth.example.com/application/o/claude-rc-sudo/ \
  --client-id <client id> \
  --user alice --approver <authentik username> \
  --key-fingerprint <sha256>
```

- `--issuer` and `--client-id` name the sudo application. The authentik setup script prints both. The issuer must use https.
- `--user` names a session user. Repeat the flag for more users. Each user gets one sudoers line.
- `--approver` names an authentik user who can approve. Repeat the flag for more approvers.
- `--runas` names a user that a command can run as. Repeat the flag for more users. The default is `root`.
- `--node-name` sets the node name. The default is the hostname. A ticket works only on the node that it names.
- Without `--helper`, the command downloads `claude-rc-elevate-linux-x64` or `claude-rc-elevate-linux-arm64` from the release of the same version and checks it against `SHA256SUMS`. A test build (`vX.Y.Z-test.<slug>.<sha7>`) downloads from its own release. A dev build has no release, so it needs `--helper`.
- `--helper <file>` takes the helper from a file. The helper runs as root, so the file must be a regular file (not a link), owned by root, and not writable by group or others. If it is not, copy it first with `sudo install -o root -m 755 <file> <dir>` and pass the copy. The command does not check a `--helper` file against a release. It prints `helper sha256: <hex>` so that you can compare it.
- The command gets the public key from the issuer directly over https. It reads `/.well-known/openid-configuration`. The `issuer` of that document must equal `--issuer` exactly, because the helper compares `iss` as text. Then it reads the `jwks_uri` on the same host. It accepts exactly one EC P-256 signing key with a plain key id and 32-byte coordinates. `--key-file <path>` takes the key from a file instead. The file holds a JWK set or one JWK.
- The command prints `sudo key fingerprint: <sha256>`. Compare it with the line that the authentik setup script printed. Pass the value with `--key-fingerprint`, or add `--interactive` and answer the question. Without one of the two, the command stops and writes nothing.

The command can also pin device keys as signers, next to authentik or without it:

```sh
sudo claude-rc-launcher elevate install \
  --user alice \
  --device-key pixel.jwk --device-fingerprint <64 hex characters> --device-name "Pixel 9" \
  --device-key spare.jwk --device-fingerprint <64 hex characters> --device-name "Spare phone"
```

- `--device-key <file>` names a file with the public key of a device: one EC P-256 JWK. The command refuses a file with a private key. Repeat the flag for more devices.
- `--device-fingerprint <hex>` is the full fingerprint of the key, 64 hex characters, as the device shows it. The command prints `device <name> fingerprint: <hex>` and compares the two. A mismatch stops the command before it writes anything. Without the flag, `--interactive` asks `Is this the fingerprint of the device <name>? [y/N]`. Without either, the command stops.
- `--device-name <text>` names the device. The default is the device id, `d-` and the first 16 hex characters of the fingerprint.
- `--device-approver <name>` is the name that the device signs as. The default is the only `--approver`, when there is exactly one. Otherwise the default is the device name.
- The device flags repeat as a group. The nth `--device-fingerprint`, `--device-name` and `--device-approver` belong to the nth `--device-key`. Give a flag once for each key, or not at all. If you give the same key twice, the command stops.

The authentik flags (`--issuer`, `--client-id`, `--approver`, and `--key-fingerprint` or `--key-file`) are all given or all left out. Without them, the node has devices only, and it needs at least one `--device-key`. A command with neither stops and writes nothing.

A second install keeps the devices and the list `removed` of the old `elevate.json`. It prints `keeping device <name> <kid>` for each one. A device of the flags with the id of a kept device replaces its name and approver, and keeps its old `addedAt`. The authentik values come from the flags only. A second install without the authentik flags removes authentik from the node, so give them again to keep it. If the old file cannot be read, the command stops and changes nothing.

The names are checked before anything is written. A session user and a run-as user must match `^[a-z_][a-z0-9_-]*[$]?$` and have at most 32 characters. The helper reads users from `/etc/passwd` and `/etc/group` only, because the release build uses no C library. A user from LDAP or sssd cannot be a session user or a run-as user.

Before it reads the helper or the key, the command checks the machine. It stops and changes nothing if one of these checks fails. One message lists every failed check.

- The CPU is x64 or arm64, because the release has a helper for these two only.
- `sudo` 1.8.0 or later is installed, or sudo-rs 0.2.0 or later (the Rust sudo of newer Ubuntu releases). `visudo` is installed too.
- `/dev/log` is a socket. The helper refuses to run a command when it cannot write its audit line, so the node needs systemd-journald or a syslog daemon.
- Each `--user` and each `--runas` user is in `/etc/passwd`. The group of each run-as user is in `/etc/group`.
- `/usr/local/libexec`, `/etc` and `/var/lib` can be written. A read-only system, such as Fedora Silverblue or NixOS, fails here.

Sudo must also read `/etc/sudoers.d`, or the sudoers line of the install has no effect. Most systems have the line `@includedir /etc/sudoers.d` or `#includedir /etc/sudoers.d` in `/etc/sudoers`. Note that `#includedir` is a directive, not a comment. If the line is missing, the command does this:

- With `--fix-sudoers`, it adds the line to `/etc/sudoers`. It writes `@includedir` for sudo 1.9.1 or later and `#includedir` for older versions.
- With `--interactive`, it asks first.
- Without either flag, it stops and changes nothing.

The command names the files in `/etc/sudoers.d` that sudo starts to read once the line is there, because sudo ignores them today. It checks the new `/etc/sudoers` with `visudo -cf`, which also reads the included files, and it keeps the old file as `/etc/sudoers.bak-claude-rc-<time>`. It adds the line only after the key is confirmed. `elevate status` reports whether `/etc/sudoers` reads `/etc/sudoers.d`.

The command writes each file to a temporary file, sets the mode, and renames it. It checks the sudoers file with `visudo -cf` first. If `visudo` refuses the file, the command writes nothing and exits with 1. The sudoers file moves last, so a failed install never leaves a sudo right without a helper.

```sh
sudo claude-rc-launcher elevate status
sudo claude-rc-launcher elevate remove
```

`sudo claude-rc-launcher elevate update [--release <tag>]` puts the helper of a release in place, with the old file kept as `.prev`. Without `--release` it takes the release of the running launcher. The service update does this step itself on a root node. A [single-user node](#single-user-node) skips it, so run this command after its update.

`status` prints each file with its mode and owner, the node name, the authentik key id, a line `device id: <kid>` for each device and whether `visudo -c` passes. It exits with 1 when a file is missing or wrong. It also works on a node with devices only. To see the names and fingerprints of the devices, run `sudo /usr/local/libexec/claude-rc-elevate devices list`. It prints the signers as JSON. `remove` deletes the sudoers file, then the configuration, then the helper. It keeps `/var/lib/claude-rc-elevate`. The folder holds no secret, and it keeps the list of used numbers, so a remove and a new install within the life of a ticket cannot replay a used ticket. Delete the folder by hand if you want it gone.

### Authentik and sudo flags of the install script

`install-binary.sh --service` can also run the authentik setup and the sudo setup in the same call. The script runs these steps after the sshd drop-in and before it checks that the service is ready. It checks all flags before it installs anything.

On a hub, give the address of authentik, the address of the hub and the API token of an authentik admin:

```sh
export AUTHENTIK_TOKEN=<api token>
sudo -E deploy/install-binary.sh --service \
  --authentik-url https://auth.example.com --public-url https://rc.example.com \
  --admin-user alex --sudo --sudo-user alice
```

- `--authentik-url` runs `claude-rc-launcher authentik-setup --public-url <url> --apply --write-hub-config <config dir>` with `AUTHENTIK_URL` set. It needs `--public-url`. `--admin-user` is optional.
- The token comes from `AUTHENTIK_TOKEN` in the environment only. It is never an argument, and the script does not print it. It stays out of `set -x` output. The script gives it to the authentik setup and to no other command. Without the token, the script stops with `set AUTHENTIK_TOKEN in the environment`. `sudo` removes most variables, so use `sudo -E` or `sudo env AUTHENTIK_TOKEN=...`. The second form puts the token into the process list for a moment, so prefer `-E`.
- `--sudo` also makes the sudo application in authentik. The setup prints `sudo issuer: <url>`, `sudo client id: <id>` and `sudo key fingerprint: <hex>`. The script needs all three lines. If one is missing, the script stops with an error.
- `--sudo-user <name>` names a session user on the hub host. Repeat the flag for more users. With at least one, the script runs `elevate install` for the hub host with the three printed values. Without one, the script skips that step and prints the `elevate install` command to run later.
- `--sudo-approver <name>` names an authentik user who can approve. Repeat the flag for more users. The default is the `--admin-user` value.
- If the authentik setup fails, the script stops with exit code 1. The binary and the unit are installed, the service was not restarted, and authentik was not fully set up. Run the same command again, because the setup is safe to repeat.
- If the elevate install fails, the script prints a warning that ends with `Run later: sudo ...` and the command, with each argument quoted so that you can paste it. Then the script goes on to the readiness check and the restart, like it does for the sshd drop-in. On a hub, the warning also says that authentik is already set up.
- A flag that takes a value stops the script with exit code 2 if the next argument starts with `--`.

On a node, give the values that the setup on the hub printed:

```sh
sudo deploy/install-binary.sh --service --node \
  --sudo --sudo-issuer https://auth.example.com/application/o/claude-rc-sudo/ --sudo-client-id <client id> \
  --sudo-user alice --sudo-approver alex --sudo-key-fingerprint <hex>
```

- With authentik, `--sudo` needs `--sudo-issuer`, `--sudo-client-id`, at least one `--sudo-user`, at least one `--sudo-approver`, and one of `--sudo-key-fingerprint` and `--sudo-key-file`. They pass to `claude-rc-launcher elevate install`. A missing value stops the script with exit code 2.
- `--sudo-device-key <file>`, `--sudo-device-fingerprint <hex>` and `--sudo-device-name <text>` pin a device. They pass to `elevate install` as `--device-key`, `--device-fingerprint` and `--device-name`. Repeat the group for each device. The script asks no question here, so each key needs its fingerprint. Give a name for each key or for none.
- With a device and none of the authentik values, the node has devices only. Then `--sudo` needs only `--sudo-user` and the device flags.
- The script has no flag for the approver of a device. The default of `elevate install` applies. To choose it, run `elevate install` with `--device-approver` instead.
- A `--sudo-*` flag without `--sudo` is an error. A hub refuses `--sudo-issuer`, `--sudo-client-id` and the two key flags, because it takes them from the setup output. A hub takes the device flags, next to the authentik values of the setup. On a hub, `--sudo` still needs `--authentik-url`. For a hub host with devices only, run `elevate install` yourself.
- `--sudo-fix-sudoers` passes `--fix-sudoers` to `elevate install`, on a hub and on a node. See [The sudo node files](#the-sudo-node-files).

Add `--interactive` to answer questions instead. On a hub, the script asks `Set up authentik now? [y/N]`, then the address of authentik, the address of the hub, the admin user and the token. It reads the token without an echo. Then it asks `Set up sudo approval for sessions? [y/N]`. On a node, it asks `Set up sudo approval on this node? [y/N]` and the sudo values. When `/etc/sudoers` does not read `/etc/sudoers.d`, both ask whether to add the include line. A flag that you gave is not asked again. Without a terminal, the script stops with `--interactive needs a terminal`.

`SKIP_SYSTEMCTL=1` does not skip these steps. The tests use a fake binary that records its arguments. The variables `AUTHENTIK_SETUP_TIMEOUT` (default 180) and `ELEVATE_TIMEOUT` (default 60) set the time limits in seconds. An older binary has no `authentik-setup` and no `elevate` command, and it starts the server instead. The time limit stops it, so the install does not hang.

`claude-rc node setup` has the same `--sudo` flags for a node. Read [Command-line client](cli.md#sudo-approval-on-a-new-node).

### Single-user node

A single-user node runs as one ordinary account instead of root. It starts sessions only as that account, so a bug in the node or a compromised session gets that account, not the host. Even a stolen hub key gives only that account on this node. It needs root once, for the install. Use it when one account is enough on the host. A node that runs sessions as several accounts stays a root node, limited by [`allowed_run_as`](configuration.md#run-as-policy).

The account must exist and have a home. To make a new one, give `--create-user <name>` in place of `--user <name>`. The new account has a group and a home of its own (mode 700), no password, no other group and the shell `/bin/bash`. If the account exists already, the script stops. Sign in to Claude once as the new account, and add what the sessions need, such as Git and `gh` credentials. The move helps only if the account cannot become root by itself: check that it is not in the `docker`, `lxd` or `sudo` group, and that `sudo -l -U <name>` lists no command without a password that can write files or start containers (for example `tee`, `cp`, `sed` or `docker`). The script warns about these groups and about `NOPASSWD` lines, and it changes nothing.

Put `deploy/claude-rc-launcher.user.service` and `deploy/node.config.example.toml` next to the script, as in the repository. Run the install as root:

```sh
sudo deploy/install-binary.sh --service --node --user alice [--sudo ...] path/to/claude-rc-launcher
```

The script:

1. Puts the binary in `~alice/.local/bin`, the unit in `~alice/.config/systemd/user` and the config in `~alice/.config/claude-rc-launcher/config.toml` (mode 600). The config has `scope = "user"`, `service_user = "alice"` and `state_dir = "~alice/.local/state/claude-rc-launcher"`. All of them belong to `alice`.
2. Runs `loginctl enable-linger alice`, so that the account's systemd manager, and with it the node, starts at boot.
3. With `--sudo`, runs `elevate install` with `--service-user alice`. That adds one sudoers line, which lets the node run `devices list` and `devices apply` of the helper as root. `devices apply` checks the signature of an existing approver on every change, so the line does not let the account change the approvers by itself. `devices remove` is not on the line.
4. Installs the sshd drop-in, unless you give `--no-sshd`. The root steps run a private copy of the binary, never the file in the account's home.

After that, fill in the config as for any node and run the same command again to start it. The logs are in `journalctl --user -u claude-rc-launcher` as `alice`, or `sudo journalctl _UID=$(id -u alice) _SYSTEMD_USER_UNIT=claude-rc-launcher.service` as root. Some systemd versions refuse `journalctl --user --machine=alice@`.

What changes compared with a root node:

- The update from the web UI or `claude-rc update` replaces `~/.local/bin/claude-rc-launcher` and restarts the unit through the user manager. It skips the sudo helper. Run `sudo ~alice/.local/bin/claude-rc-launcher elevate update` after it: sudo does not search `~/.local/bin`.
- The node cannot check the sshd configuration (`sshd -T` needs root), so the web UI shows that the node did not check.
- Managed SSH keys work for the account only.

To move an existing root node, for example when one account is enough there, run these steps from a terminal on the host, not from a session that the node started with `claude-rc sudo`. Such a command runs inside the launcher service, so step 1 stops it halfway. Plan for root access in a terminal until the end: once the old node stops, `claude-rc sudo` works only from a session that the new node started with sudo requests on.

1. Stop and disable the root service: `sudo systemctl disable --now claude-rc-launcher`.
2. Run the install with `--user <name>`. Before you start the node, copy the old state folder to the new one, so that the node keeps its TLS key and the pin of the hub stays valid: `sudo cp -a /var/lib/claude-rc-launcher/. ~<name>/.local/state/claude-rc-launcher/` and `sudo chown -R <name>:<name> ~<name>/.local/state/claude-rc-launcher`. Copy the `[[node_auth.*]]` rows, `name`, `port`, `host` and `tls.names` from `/etc/claude-rc-launcher/config.toml` into the new config.
3. The old session units stay in `/etc/systemd/system`, and the new node does not manage them. Stop and delete them by hand first: `sudo systemctl disable --now claude-rc-<id>.service` and remove the file. The marker on the first line, `# managed-by: claude-rc-launcher`, shows which session units are the launcher's. Delete the old background-session unit `claude-rc-daemon-<name>.service` too. It has no marker, and the old and the new daemon unit each stop the other's daemon when they start. Then start each session again from the web UI: the node writes it as a user unit. A new session cannot start while the old unit of the same folder runs, because Claude serves a folder only once. Turn on its SSH and sudo requests again in its options.
4. With sudo approval, add the line of the account: `sudo ~<name>/.local/bin/claude-rc-launcher elevate install ... --service-user <name>`, with the same flags as the first install.
5. Remove the old binary, `sudo rm /usr/local/bin/claude-rc-launcher`, so that a later `sudo claude-rc-launcher elevate update` cannot run the old version. Run that command as `sudo ~<name>/.local/bin/claude-rc-launcher elevate update` from then on.

Active SSH grants end, as on any restart.

### Hub in its own account

A hub can run in an account that has no sessions. Then no session can read the hub key, the SSH vault or the login secrets, and neither the hub nor the node of that machine runs as root. Use it for a new hub. It was tested on one host with systemd, beside another hub: the install, the restart, SSH maintenance through a node, updates and their rollback. The login through authentik, a sudo approval and a reboot were not part of that test.

Put `deploy/claude-rc-launcher.hub.user.service` and the example config next to the script, as in the repository. Then run, as root:

```sh
sudo deploy/install-binary.sh --service --hub-only path/to/claude-rc-launcher
```

The flags for authentik and `--trusted-network` work as for any hub. With `--trusted-network`, the separate account does not help against sessions on the same machine: they reach the hub from a trusted address and act as admin.

| Flag | The account of the hub |
|---|---|
| none | `claude-rc-hub`. The script makes it if it does not exist |
| `--create-user <name>` | A new account. The script stops if it exists |
| `--user <name>` | An account that exists |

The script:

1. Makes the account, if it is new: a system account without a password, a login shell or another group, with the home `/var/lib/<name>` (mode 700). It gets a user number from 500 to 899 that no account and no running process has. A container without user namespaces shares the user numbers of the machine, and many images use 999 and the numbers just below. With `--user`, the script warns if a process in a container has the number of the account.
2. Puts the binary, the unit, the config and the state in the home of the account, in the layout of a [single-user node](#single-user-node). The config has `local_node = "none"`. Read [A hub without sessions](configuration.md#a-hub-without-sessions).
3. Runs `loginctl enable-linger` for the account, so that the hub starts at boot.

It refuses the account of a node, because a session of that node could read the keys of the hub. If a hub runs as a system service on the machine, the script installs the new one but does not start it.

For sessions on the same machine, install a node in another account, and pair it like any other node, with the address `https://127.0.0.1:8443`:

```sh
sudo deploy/install-binary.sh --service --node --user alice path/to/claude-rc-launcher
```

Each of the two has its own copy of the binary and its own update. The logs of the hub are in `sudo journalctl _UID=$(id -u claude-rc-hub) _SYSTEMD_USER_UNIT=claude-rc-launcher.service`.

There is no command that moves an existing hub with its sessions into this setup.

## Windows node

A Windows machine can be a node that a hub controls. It cannot be a hub. The service runs the node binary through
[WinSW](https://github.com/winsw/winsw) (the Windows service wrapper), which restarts it after a failure.

### Before you start

- Install `claude` and sign in as the Windows user that the service will run as. The sign-in and the workspace-trust data
  are in that user's profile (`%USERPROFILE%\.claude.json`). `SYSTEM` and the built-in service accounts do not work.
- You need an elevated PowerShell (Run as administrator) and the password of that user.
- The hub must run 0.5.0 or later (see [Upgrading from 0.4](multi-host.md#upgrading-from-04)).

### Install

One line, in an elevated PowerShell:

```powershell
irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1 | iex
```

The script downloads the release zip that has the other installer files, checks it against `SHA256SUMS`, and runs the
installer inside. `| iex` cannot take parameters, so give options as environment variables, and set them first:

```powershell
$env:CLAUDE_RC_OPEN_FIREWALL = '1'   # also: CLAUDE_RC_RELEASE='v1.2.3', CLAUDE_RC_CLIENT_ONLY='1', CLAUDE_RC_NO_CLIENT='1', CLAUDE_RC_NO_SSH_CLIENT='1'
irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1 | iex
```

Or run it as a script block, which does take parameters (`-ClientOnly`, `-OpenFirewall`, `-Release v1.2.3`, ...):

```powershell
& ([scriptblock]::Create((irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1))) -OpenFirewall
```

`iex` runs whatever the URL returns, with administrator rights. The check against `SHA256SUMS` guards the download of the
zip and the binaries, but both come from the same release, so it does not protect against a release that is itself
bad. To read the script before you run it, save it and run the file. A file that is run alone works the same way:

```powershell
irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1 -OutFile install.ps1
notepad install.ps1
.\install.ps1 -OpenFirewall
```

From a clone, run `.\deploy\windows\install.ps1` instead. It uses `dist\claude-rc-launcher-win-x64.exe` when that file
exists (`bun run build:win` makes it). `-Binary <file>` and `-Release v1.2.3` choose another binary.

The installer puts everything under one parent folder, `C:\Program Files\claude-rc` (`-InstallDir` changes it):

- `bin\claude-rc.exe` is the command-line client. The folder `bin` is on the machine `PATH`. Open a new terminal to use
  `claude-rc`. The installer sets an explicit ACL on `bin`: only `SYSTEM` and Administrators can write there, whatever
  `-InstallDir` is.
- `service\` holds the node binary, WinSW and a small launcher script. The service account gets Modify rights on this
  folder only, so it cannot replace a program on the `PATH`.

The installer also records the full path of the client in the registry value `HKLM\SOFTWARE\claude-rc`, `Client` (a
`REG_SZ`). The node reads it to find the client. By default only administrators can write under `HKLM\SOFTWARE`, so a
user without administrator rights cannot make the node run another program. `-NoClient` skips the client, the `PATH`
entry and the registry value. `-ClientBinary <file>` chooses the file. `-ClientOnly` installs only the client, the `PATH`
entry and the registry value, with no node and no service. The script keeps the other entries of the `PATH` as they are
and adds the folder only once.

The script also checks for the Windows OpenSSH client, version 9.0 or newer, because SSH requests need it. The check looks only in
`%SystemRoot%\System32\OpenSSH` and `%ProgramFiles%\OpenSSH`. If the client is missing, the script adds it with
`Add-WindowsCapability` and then with `dism.exe` if that fails. If it cannot install a client, it prints the reason and goes on.
SSH requests then stay off. The switch `-NoSshClient` skips this step.

The script creates `C:\ProgramData\claude-rc-launcher\config.toml` from `deploy\windows\node.config.example.toml`. It never
changes an existing `config.toml`. It limits the data folder (it holds the certificate key) to `SYSTEM`, Administrators and
the service account. WinSW then asks for the account and its password: enter the user that you signed in to `claude` with.
The service starts when `config.toml` has no placeholders left and has at least one `[[node_auth.hub_key]]` or
`[[node_auth.secret]]`. Otherwise the script says what to fill in and lists each line that still has a placeholder. Edit the file and run the same install command again.
`-OpenFirewall` adds an inbound rule for the port in `config.toml`, for Private and Domain networks only.

### Older installs

Earlier versions used `C:\Program Files\claude-rc-launcher` for the node and
`C:\Program Files\claude-rc` for the client. If the service is registered in
`C:\Program Files\claude-rc-launcher` and you run the installer again without `-InstallDir`, the service stays there
(it gets the same Modify grant there), because moving a running service needs an uninstall and an install. The installer
stops with an error if the service runs from another folder than the one it would use. After `-Uninstall`, a new install
uses the new layout, even if old files remain. The client goes to the new `bin` folder. The installer deletes the old
`C:\Program Files\claude-rc\claude-rc.exe`, takes `C:\Program Files\claude-rc` off the `PATH` (a custom `-InstallDir` leaves the `PATH` unless it
holds the old client) and adds `C:\Program Files\claude-rc\bin`. The old registry folder `C:\ProgramData\claude-rc-registry` is no longer used. You can
delete it.

Then pair the node with the hub as in [Add a node](cli.md#add-a-node): `claude-rc host add win --url https://<this-pc>:8443`.

### What is different from Linux

- `[instance]` takes `service_user`, `service_home`, `roots`, `claude_bin`, `claude_rc_args` and `name_prefix`.
  `scope`, `unit_dir`, `service_path` and `ssh_auth_sock` are errors, because they describe a systemd unit.
  `service_user` must be the account that the service runs as. The node stops at start-up if it is not.
- Every instance runs as the service account. `--user` is refused. The default `service_home` is `%USERPROFILE%`, the
  default `roots` is that folder, and the default `tls.state_dir` is `C:\ProgramData\claude-rc-launcher`.
- If the service account is an administrator, each session has two entries: `<user>` and `<user> (admin)`. The plain
  entry is the default and runs the session restricted. The `(admin)` entry runs it with the full service token, as
  before. A service account that is not an administrator has one entry and no change.
- A restricted session keeps one privilege, the Administrators group is deny-only, and the integrity level is Medium.
  The cost is that access which only the Administrators group gave is gone. Use `(admin)` for work that needs it.
  A restricted session gets the registry environment of the account, not variables that are set only on the service.
- Saved sessions of an administrator service restart restricted after this release. Start them again as `(admin)` if
  they need the old behavior.
- Instances live and die with the node process. The node keeps a list in `<state_dir>\instances\instances.json` and
  starts those instances again when it starts. Logs of each instance are in `<state_dir>\instances\logs\<id>.log`.
- `claude` trusts a folder only if `.claude.json` has an entry for the path with forward slashes and the same
  letter case, for example `C:/Users/me/proj`. The node writes that form when you start an instance with `--force`, and
  it ignores backslash entries because `claude` does too.
- The service and update logs are in `C:\ProgramData\claude-rc-launcher\logs`.

### Sudo approval on Windows

Sudo approval lets a session run one command as `SYSTEM` after the owner approves that exact command on the phone. Read [Run one command as root](cli.md#run-one-command-as-root) for the `claude-rc sudo` command and [Sudo approval](security.md#sudo-approval) for the guarantee and the limits. The authentik setup on the hub prints the issuer, the client id and the key fingerprint. Give them to the installer with `-Sudo`, in an elevated PowerShell:

```powershell
.\install.ps1 -Sudo -SudoIssuer https://auth.example.com/application/o/claude-rc-sudo/ -SudoClientId <client id> -SudoApprover alex -SudoKeyFingerprint <hex>
```

`| iex` cannot take these parameters. Use the script block form:

```powershell
& ([scriptblock]::Create((irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1))) -Sudo -SudoIssuer https://auth.example.com/application/o/claude-rc-sudo/ -SudoClientId <client id> -SudoApprover alex -SudoKeyFingerprint <hex>
```

- `-SudoApprover` names an authentik user who can approve. Give more users with commas: `-SudoApprover alex,sam`.
- `-SudoNodeName` sets the node name. The default is the computer name. A ticket works only on the node that it names.
- The session account is the account of the service (`-Account`). The installer writes its name in the spelling that Windows gives it, with its SID.
- The installer gets the public key from the issuer over https, with the same rules as `elevate install` on Linux. The `issuer` of the discovery document must equal `-SudoIssuer` exactly. The `jwks_uri` must be on the same host. The key set must hold exactly one EC P-256 signing key. `-SudoKeyFile <path>` takes the key from a file instead.
- The installer prints `sudo key fingerprint: <hex>`. With `-SudoKeyFingerprint`, it compares the two and stops if they differ. Without it, it asks you to confirm. It does both before it changes anything.
- A release zip that has no `-Sudo` option stops the install with `A sudo install needs a newer release`.
- `-Sudo` cannot be used with `-ClientOnly`.

`-SudoDeviceKey` pins device keys as signers, next to authentik or without it:

```powershell
.\install.ps1 -Sudo -SudoDeviceKey pixel.jwk,spare.jwk -SudoDeviceFingerprint <hex>,<hex> -SudoDeviceName "Pixel 9","Spare phone"
```

- `-SudoDeviceKey` takes one or more JWK files, separated by commas. The installer refuses a file with a private key.
- The nth `-SudoDeviceFingerprint` (64 hex digits) and the nth `-SudoDeviceName` belong to the nth key. Give one for each key, or none. Without fingerprints, the installer prints each fingerprint and asks you to confirm each device.
- The name defaults to the device id. The approver of a device is the only `-SudoApprover`, when there is exactly one. Otherwise it is the device name. The installer has no parameter for it.
- Without `-SudoIssuer`, `-SudoClientId`, `-SudoApprover` and a key, the node has devices only.
- A second run keeps the devices and the list `removed` of the old `elevate.json`, as on Linux. The authentik values come from the parameters only.

The installer writes these parts:

- `bin\claude-rc-elevate.exe` is the helper. It is a small Go program. Only `SYSTEM` and Administrators can write `bin`, and the service account cannot change it.
- `C:\ProgramData\claude-rc-elevate\elevate.json` holds the node name, the signers (the authentik values, the device keys, or both), the session account and the fixed `PATH`. It holds no secret. The folder and the file belong to Administrators. `SYSTEM` and Administrators have full control. The session account can read the folder and the file, and nothing more.
- `C:\ProgramData\claude-rc-elevate\used\` holds the list of used tickets. Only `SYSTEM` and Administrators can open it.
- The service `claude-rc-elevate` runs the helper as `LocalSystem` and starts with Windows. It listens on the named pipe `\\.\pipe\claude-rc-elevate`. The node service uses the same pipe to apply a device change and to list the signers. In an elevated PowerShell, `bin\claude-rc-elevate.exe devices list` and `devices remove <kid>` list the signers and remove a device by hand.
- The event source `claude-rc-elevate` in the Application log. The helper writes one audit record for each command there, and it refuses to run a command when it cannot write the record.

The fixed `PATH` holds the folders of the machine `PATH` that the helper accepts. The helper refuses a folder if an account other than `SYSTEM`, Administrators or TrustedInstaller can write it or a folder above it. The installer prints each folder that it skips and the reason. If no folder is left, it stops.

The installer can run again. It replaces the helper only when the file changed, and it writes `elevate.json` only when the text changed. If the service does not start, the installer prints a warning. The reason is in the Application event log, source `claude-rc-elevate`.

### Updating

`claude-rc update --all-nodes` updates a Windows node like any other. Run it from a Linux or macOS
client. The node updates its own `claude-rc.exe` first, when its service account can write the client folder. An
administrator service account can. The old client stays as `claude-rc.exe.prev`. Then the node downloads
`claude-rc-launcher-win-x64.exe`, checks it against `SHA256SUMS`, runs the new binary once with `--version`, swaps it in
by renaming files (a running `.exe` can be renamed but not overwritten) and restarts. The old binary stays as
`claude-rc-launcher.exe.prev`. If the new binary does not stay up for 30 seconds, the launcher puts the old one back
after three tries, about 20 seconds in all, and writes the reason to `logs\update.log`. Installing the same release
again with `install.ps1` also works. The service account needs write access to the install folder for this. The script
gives it Modify rights there. The service already runs as that account, so this does not give it more power.

If the service account cannot write the client folder, the node leaves the client as it was. The update report shows
that client as failed and says to update it by hand. Run `install.ps1 -ClientOnly` in an elevated PowerShell. This
failure does not stop the update of the service.

On a node with the elevate service (`install.ps1 -Sudo`), the update also replaces the sudo helper, after the clients
and before the node binary. It downloads `claude-rc-elevate.exe`, checks it against `SHA256SUMS`, and runs the new
file with `version`. Then it stops the elevate service, renames the old helper to `claude-rc-elevate.exe.prev`, puts
the new one in place and starts the service. If the new helper does not start, the old one goes back and starts again.
Stopping the service ends a command that runs at that moment. If the helper cannot be replaced, for example because
the service account is not an administrator, the old helper stays and runs, and the node binary is still updated. The
update record on the hub then has the warning `sudo helper: ... Update the sudo helper by hand: run install.ps1 -Sudo
in an elevated PowerShell`, and `claude-rc update --all-nodes` shows the row as failed and exits with code 1.

Until you update a failed client by hand,
`claude-rc update --all-nodes` exits with code 1 for that Windows host. The
`claude-rc update` command still does not run on Windows. See [Command-line client](cli.md).

### Remove

`.\install.ps1 -Uninstall` removes the service, the firewall rule and the `PATH` entries. It keeps the
files, the registry value `HKLM\SOFTWARE\claude-rc`, the config and the certificate, and it prints what it kept. The
password of the account and the recovery actions are set when the service is registered. To change them, uninstall and
run the script again.

`-Uninstall` also removes the elevate service, its event source, `bin\claude-rc-elevate.exe` and `elevate.json`. It
keeps `C:\ProgramData\claude-rc-elevate\used\`, because that list stops a new install from running a used ticket again.
Delete the folder by hand if you want it gone.

## Print the version

Run `--version` on either binary to print its version.

```sh
claude-rc --version             # claude-rc 0.2.0
claude-rc-launcher --version    # claude-rc-launcher 0.2.0
```

A release prints the plain tag version, for example `0.2.0`. A local build prints `<last tag>+<branch>.<short sha>`, for
example `0.2.0+feat-multi-host.dbe45d4`. It adds `.dirty` when tracked files have changes. A build outside a git
checkout, or a run from source, prints `dev`. Neither binary needs a login, a network or a config file for this.
