# Hub without root: an unprivileged hub and a separate node for the hub machine

Status: draft for the owner's review (2026-12-25). This is step 3 of
[issue 229](https://github.com/kbirger/claude-rc-launcher/issues/229) (run the hub and nodes without root). Step 1,
the run-as policy, was merged in PR 230. Step 2, single-user nodes, was merged in PR 231. Both shipped in v0.46.0.

The first assessment is in the project file `no-root/2026-12-21-no-root-assessment.md`. This spec follows its option B
and settles the open points of its phase 2.

## Intent

The hub is the process that faces the network: OIDC, cookies, HTTP parsing, push and the browser streams. Today it
also runs the sessions of its own machine, as the embedded host `local`, so it runs as root on any machine where it
starts sessions as more than one account. A bug in the hub then gives root.

The hub needs no root for its own work. Every root need comes from the embedded node. So:

- the hub runs as its own system account, `claude-rc`, in a hardened unit with no capabilities;
- the sessions of the hub machine run in a separate node process, which pairs with the hub like any remote node,
  over loopback HTTPS with a pinned certificate and Hub-Proof;
- a hub compromise then gives the `claude-rc` account. It can still send signed requests to the nodes, but only
  within each node's own `allowed_run_as` ceiling (step 1), and every request is in the node's audit log.

## What is not the goal

- **A multi-user node without root.** Starting sessions as several accounts is root by nature. Such a node stays
  root, limited by `allowed_run_as`. A node for one account can already run without root (step 2).
- **A new transport.** Loopback HTTPS with the pin and Hub-Proof needs no new auth code. A Unix socket would need a
  new proof audience, because the audience is bound to the certificate. It can come later.
- **Removing the embedded mode now.** It stays the default. Removing it is a breaking change for a later release.

## Design

### 1. A hub with no local node

A new hub key, `local_node`:

| Value | Meaning |
|---|---|
| `"embedded"` (default) | Today's behaviour. The hub builds the node `local` in its own process. |
| `"none"` | The hub builds no local node. It has no instances, no session catalog, no SSH control sockets, no sudo signer router and no updater of its own. The hub machine's sessions, if any, run in a separate node that is listed under `[[hosts]]` or added with `host add`, like any other node. |

With `"none"`, `assembleHub` skips the driver parts, the local session index, the local SSH parts, the local
sudo router, the daemon refresh and the local announce. The host list has no `local` row. The browser API has no
`/local` mount. Every place that reads `LOCAL_HOST` (about 35 uses in 13 files) gets "there is no local host" as a
normal case, as it already does when a node is offline.

The hub still refuses `local_node = "none"` together with an `[instance]` table, so that a config that expects
local sessions fails loudly instead of showing an empty host.

### 2. The hub machine's node gets a real host id

Recommendation: the separate node gets a normal host id, for example the machine name `aihub`. The id `local` stays
reserved and means only "the embedded node".

Why not keep `local` for the separate node:

- `local` is special in many places (the host list, the update record, the hub's own update, `address.ts`, the
  process tree, the sudo router, the SSH target service). A registry host called `local` would need a second meaning
  in each of them.
- With a real id, the separate node takes exactly the code path of a remote node, which is the point of the split.
  Local events then also pass the node-stream checks of `StreamEventRouter`.

The cost is a one-time rename of the state keyed on `local`. The rename of `win` to `kirstation4` on 2026-12-19 was
done by hand in six files (`managed-hosts.json`, `pins/<id>.pem`, `ssh/targets.json`, `sudo/devices.json`,
`updates.json`, `update-history.json`). This step adds a command for it (section 6), because doing it by hand is
easy to get wrong.

Phones and the helper on the hub machine keep working: the helper's `elevate.json` names the node by its own `node`
field, not by the hub's host id.

### 3. Maintenance grants run on the node

Today the hub runs `ssh -F <config>` itself (`ssh/hub/maintenance.ts`, `SshService.runStep`), against the agent
socket and the config that the embedded node wrote for the grant. A separate hub cannot read those root-owned files,
and should not run ssh with a grant key at all.

New node route: `POST /api/ssh/grants/:id/run` with `{ command }`. The node checks that the grant is active, is a
maintenance grant and belongs to the hub's request, then runs one provisioner command with the same `sshArgs`, the
same clean environment and the same output limits as today, and returns `{ code, stdout, stderr }`. The hub's
`runStep` calls this route instead of a local `ssh` child. The hub then needs no ssh program.

`MaintenancePlanner.requireLocalSource` names a configurable node instead of `local`: a new hub key
`ssh.maintenance_node`, default `local` with the embedded node, required with `local_node = "none"` when any target
uses the provisioner.

The issue 220 work (a standing SSH agent per instance) leaves maintenance grants alone. This route runs ssh with the
grant's own socket and a clean environment, never with an instance's standing agent. That was agreed with the issue
220 thread on 2026-12-25.

### 4. The hub's own update

An unprivileged hub must not write `/usr/local/bin`, and must not choose the bytes of a binary that root runs.

Recommendation: one binary for both units, owned by root, and the hub machine's node updates it.

- The node's updater learns one extra unit to restart after the binary is in place: `update.restart_also =
  ["claude-rc-hub"]` in the node config, written by the installer. The watchdog checks both units and rolls the
  binary back if either fails within its 30 seconds.
- "Update the hub" in the web UI and `claude-rc update` become "update the node that hosts the hub". The hub learns
  which node that is from a hub key `update.hub_node = "<id>"`. Without it, the hub shows "update the hub by hand"
  and the install command.
- A hub machine with no node at all is updated by hand with `deploy/install-binary.sh`.

The other way is a hub-owned copy of the binary in the hub's state folder, updated by the hub itself. It needs no
node, but the hub would then also need the right to restart its own system unit (a sudoers or polkit rule), and
the rollback watchdog would need to run as root. This spec does not take that way.

### 5. The hub unit

`deploy/claude-rc-hub.service`, a system unit:

```ini
[Service]
User=claude-rc
Group=claude-rc
ExecStart=/usr/local/bin/claude-rc-launcher --config /etc/claude-rc-hub/config.toml
StateDirectory=claude-rc-hub
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
```

The node keeps `claude-rc-launcher.service` and `/etc/claude-rc-launcher`, so a node machine looks the same as
today. The hub gets its own config folder and state folder, owned by `claude-rc`, with the hub key, the vault, push
keys, the OIDC secret, the host pins and the update records.

The hub never reads a home folder in this mode, because session catalogs and rules come from nodes. That is what
lets `ProtectHome=yes` work.

### 6. Install and move

New installer flag: `deploy/install-binary.sh --service --hub-only`. It creates the `claude-rc` system account,
installs `claude-rc-hub.service` and `/etc/claude-rc-hub/config.toml` with `local_node = "none"`, and needs no
`[instance]` table.

To put a node on the same machine: `deploy/install-binary.sh --service --node` as today, then pair it with
`claude-rc host add` from the hub as for any node, with the URL `https://127.0.0.1:<port>`. The installer can do the
pairing when both flags are given: it writes `tls.names = ["127.0.0.1"]`, starts the node, reads its certificate,
and adds the host to the hub with its id.

To move an existing embedded hub (aihub), a new root command:

```sh
sudo claude-rc-launcher hub split --node-id aihub
```

It stops the hub, then:

1. creates the `claude-rc` account;
2. copies the hub parts of `/etc/claude-rc-launcher/config.toml` and the hub state into `/etc/claude-rc-hub` and
   `/var/lib/claude-rc-hub`, owned by `claude-rc`, and sets `local_node = "none"`;
3. writes a node config from the same file: `mode = "node"`, the old `[instance]`, `tls.names = ["127.0.0.1"]` and
   the hub's public key under `[[node_auth.hub_key]]`;
4. renames `local` to the new id in the hub state files (the six files of section 2), and writes the node's pin;
5. installs `claude-rc-hub.service`, then starts the node and the hub;
6. keeps a backup of every file it changed and prints the command that undoes the move.

The session units, `elevate.json`, the sshd drop-in and the node's TLS key stay. Active SSH grants end, as on any
restart. `--dry-run` prints every step and changes nothing.

### 7. What changes for the code

- `dependency-injection/hub.ts`: build the local parts only for `"embedded"`.
- `ssh/hub/SshService.ts`, `MaintenancePlanner.ts`: maintenance through the node route.
- `ssh/node`: the route and the grant check.
- `updates/`: `restart_also` on the node, `hub_node` on the hub, the watchdog for two units.
- `hosts/`, `sessions/ProcessTreeHub.ts`, `NodeInstanceLister.ts`, `SshTargetService.ts`: no local host as a
  normal case.
- `platform/linux`: the `hub split` command, the installer flag, the hub unit.
- Windows: no change. A Windows machine is never a hub.

## Footers and compatibility

- Everything is opt-in, so no `BREAKING CHANGE` and no `MANUAL-UPDATE` footer.
- Remote nodes need no update for the hub to use `local_node = "none"`, except the hub machine's own node, which
  needs this release for the maintenance route and `restart_also`.
- A later release can make `"none"` the default and then remove the embedded mode. That one is breaking, with
  `MANUAL-UPDATE-HUB:` steps that run `hub split`.

## Hand test

On aihub, after a backup: run `hub split --dry-run`, then `hub split`. Then check:

- login;
- sessions on the hub machine's node and on the other nodes;
- SSH requests and a maintenance grant;
- a sudo approval;
- a hub update through the node, and its rollback;
- a reboot.

## Open questions for the owner

1. **Host id of the hub machine's node:** a real id with a rename (recommended), or keep `local`?
2. **The hub's update:** through the hub machine's node with one shared root binary (recommended), or a hub-owned
   copy that the hub updates itself?
3. **Move command:** a `hub split` command (recommended), or documented manual steps like step 2?
4. **aihub's LXC:** is it fine for the hub unit's sandbox options? Some, such as `PrivateDevices` and
   `ProtectKernelTunables`, can fail in an unprivileged container. The hand test will show it, and the unit can
   drop what the container refuses.
