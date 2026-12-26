# Hub without root: the hub in its own account, the hub machine's sessions in a single-user node

Status: draft for the owner's review, rewritten 2026-12-26. This is step 3 of
[issue 229](https://github.com/kbirger/claude-rc-launcher/issues/229) (run the hub and nodes without root). Step 1,
the run-as policy, was merged in PR 230. Step 2, single-user nodes, was merged in PR 231. Both shipped in v0.46.0.

### Decisions so far

- **Nothing runs as root** (owner, 2026-12-26). What needs root goes through sudoers.
- **Accounts** (owner, 2026-12-26, "Yes your proposal for accounts is reasonable"): each node shares one ordinary
  account with its sessions, as kirhub does since PR 231. The hub gets an account of its own, and no session runs
  as that account, because the hub key commands every node.
- **The hub machine's node gets a real host id** (owner, 2026-12-26: "real node").
- **One build for both** (owner, 2026-12-26: "single binary"). On the hub machine there are two copies of it, see
  section 4.
- **A move command is for migration** (owner asked, 2026-12-26). This spec keeps one, `hub split`.

### Earlier drafts

The first draft (2026-12-25) kept a root node on the hub machine. The second (2026-12-26) ran hub and node in one
process as a service account, with a root helper for sessions as several accounts. Both are replaced by the
decisions above. The root helper for a multi-account node stays a possible later step, not part of this one.

## Intent

The hub faces the network: OIDC, cookies, HTTP parsing, push and the browser streams. It holds the hub key, which
every node obeys. Today it also runs its machine's sessions, as the embedded host `local`, and on aihub it runs as
root.

After this step, the hub machine runs two processes, neither as root:

| Process | Account | Holds | Runs sessions |
|---|---|---|---|
| Hub | `claude-rc-hub`, a system account with a home | the hub key, the SSH vault, push keys, the OIDC secret, host pins, update records | no |
| Node | an ordinary account, for example `kirill` | the node's TLS key | yes, as that account |

A session on the hub machine can then reach only its own account and its own node. It cannot read the hub key. A hub
compromise gives `claude-rc-hub`, which can send signed requests to the nodes within each node's ceiling, as today.

## Design

### 1. A hub with no local node

New hub key `local_node`:

| Value | Meaning |
|---|---|
| `"embedded"` (default) | Today's behaviour. The hub builds the node `local` in its own process. |
| `"none"` | The hub builds no local node: no instances, no session catalog, no SSH control sockets, no sudo signer router, no daemon refresh and no local announce. The host list has no `local` row, and the browser API has no `/local` mount. |

With `"none"`, the places that read `LOCAL_HOST` (about 35 uses in 13 files) treat "there is no local host" as a
normal case, as they already do for an offline node. The hub refuses `"none"` together with an `[instance]` table, so
that a config that expects local sessions fails loudly.

`USER_SCOPE_HUB_WARNING` (the warning about a hub that runs sessions as its own account) does not fire with `"none"`.

### 2. The hub machine's node

It is a single-user node, exactly as PR 231 built: a user unit of its account, with linger, the binary in
`~/.local/bin`, the config in `~/.config/claude-rc-launcher`. The hub pairs with it like any node, over
`https://127.0.0.1:<port>` with its certificate pinned and Hub-Proof, under a real host id such as `aihub`.

The id `local` stays reserved and means only "the embedded node". A real id means the node takes the code path of
every remote node, and its events pass the node-stream checks of `StreamEventRouter`.

The cost is a one-time rename of the hub state keyed on `local`: `managed-hosts.json`, `pins/<id>.pem`,
`ssh/targets.json`, `sudo/devices.json`, `updates.json` and `update-history.json`. The rename of `win` to
`kirstation4` on 2026-12-19 touched these six files by hand. `hub split` does it (section 6).

### 3. Maintenance grants run on the node

Today the hub runs `ssh -F <config>` itself (`ssh/hub/maintenance.ts`, `SshService.runStep`), against the agent
socket and the config that the embedded node wrote. A hub in another account cannot read those files, and should not
run ssh with a grant key.

New node route `POST /api/ssh/grants/:id/run` with `{ command }`. The node checks that the grant is active, is a
maintenance grant and was made for this hub's request. It runs one provisioner command with the same `sshArgs`, the
same clean environment and the same output limits as today, with the grant's own socket and never an instance's
agent, and returns `{ code, stdout, stderr }`. The hub's `runStep` calls this route. The hub then needs no ssh
program. This was agreed with the issue 220 thread on 2026-12-25, and its later drafts keep it.

`MaintenancePlanner.requireLocalSource` names a configurable node instead of `local`: hub key
`ssh.maintenance_node`, default `local` with the embedded node, and required with `"none"` when any target uses the
provisioner.

### 4. Updates: one build, two copies

The hub must not run a binary that the node's account can change: a session could replace it and read the hub key.
So the hub has its own copy, owned by `claude-rc-hub`, and the node has its own, owned by its account.

- **The hub** runs in the step 2 layout too: a user unit of `claude-rc-hub` with linger, the binary in
  `~claude-rc-hub/.local/bin`. Its update is the step 2 updater, unchanged: it downloads the release, checks
  `SHA256SUMS`, swaps its own binary and restarts through its own user manager, with the watchdog.
- **The node** updates as any single-user node, from the hub as today.
- **The sudo helper** is a root binary, updated by root with `elevate update`, as in step 2.

"Update the hub" in the web UI still means the hub's own update. To update the whole machine, update the hub and
the node, as for any other node.

A user unit has fewer sandbox options than a system unit. The hub's protection is its own account: no session runs
as `claude-rc-hub`, and its home is mode 700. The unit still sets what works for a user unit (`NoNewPrivileges=yes`,
`PrivateTmp=yes` where the user manager allows it). The hub needs no sudo, so `NoNewPrivileges=yes` is safe there.

### 5. Install a new hub

New installer flags: `deploy/install-binary.sh --service --hub-only --user claude-rc-hub`. It creates the system
account with a home if it does not exist, installs the hub in the step 2 layout, writes `local_node = "none"`, and
enables linger. Step 2's installer refuses a hub with `--user`; this lifts that refusal for `--hub-only` only.

To run sessions on the same machine, install a single-user node as in step 2
(`--service --node --user <account>`), then pair it with `claude-rc host add` and the URL
`https://127.0.0.1:<port>`.

### 6. Move an existing hub: `hub split`

A root command, run once on the hub machine:

```sh
sudo claude-rc-launcher hub split --node-id aihub --node-user kirill [--dry-run]
```

It stops the hub service, then:

1. creates `claude-rc-hub` and enables linger for it and for the node account;
2. moves the hub parts of `/etc/claude-rc-launcher/config.toml` and the hub state from `/var/lib/claude-rc-launcher`
   into the hub account's layout, sets `local_node = "none"`, and makes them mode 600, owned by `claude-rc-hub`;
3. writes the node's config in the node account's layout from the same file: `mode = "node"`, the old `[instance]`
   with `scope = "user"`, `tls.names = ["127.0.0.1"]` and the hub's public key under `[[node_auth.hub_key]]`;
4. renames `local` to the node id in the six hub state files, and writes the node's pin once the node has made its
   certificate;
5. installs both user units and a private copy of the binary for each account, starts the node, then the hub;
6. keeps a backup of every file it changed, and prints the commands that undo the move.

`--dry-run` prints each step and changes nothing. Active SSH grants end, as on any restart.

What the command does not do:

- **Old session units.** The embedded node's units stay in `/etc/systemd/system`. As in step 2, they must stop
  before the new node starts the same folders, because Claude serves a folder only once. The command lists them and
  prints the commands that stop and remove them.
- **Root sessions.** Sessions that ran as root now run as the node account. Anything that needs root goes through
  `claude-rc sudo` with a phone approval.

What a single-user node gives up, as in step 2: managed SSH keys install only into the node account's own
`authorized_keys` (no longer into root's or another account's), the node cannot check the sshd configuration
(`sshd -T`), and it skips client copies owned by root and the helper's update.

### 7. What changes for the code

- `dependency-injection/hub.ts`: build the local parts only for `"embedded"`.
- `hosts/`, `sessions/ProcessTreeHub.ts`, `NodeInstanceLister.ts`, `SshTargetService.ts`, `updates/`: no local host
  as a normal case.
- `ssh/hub/SshService.ts`, `MaintenancePlanner.ts`, `ssh/node`: the maintenance route.
- `config/`: `local_node`, `ssh.maintenance_node`.
- `platform/linux`: the `hub split` command.
- `deploy/install-binary.sh`: `--hub-only` with `--user`.
- Windows: no change. A Windows machine is never a hub.

## Footers and compatibility

Opt-in: `local_node` defaults to `"embedded"`, so no `BREAKING CHANGE` and no `MANUAL-UPDATE` footer. Remote nodes
need no update for the hub to use `"none"`, except that a node used as `ssh.maintenance_node` needs this release for
the maintenance route. A later release can make `"none"` the default and remove the embedded mode. That one is
breaking, with `MANUAL-UPDATE-HUB:` steps that run `hub split`.

## Hand test

On aihub, after a backup: `hub split --dry-run`, then `hub split`. Then check:

- login;
- sessions on the aihub node and on the other nodes;
- an SSH request, and a maintenance grant;
- a sudo approval;
- a hub update and its rollback, and a node update;
- a reboot, which starts both through linger.

## Open questions for the owner

1. **The node account on aihub:** which account should aihub's sessions run as? Today they run as root.
2. **Which rights does that account keep?** Docker or lxd group membership, or passwordless sudo for commands that
   lead to root, would undo the gain, as found on kirhub on 2026-12-24.
