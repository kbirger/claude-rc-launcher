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
- **Setup takes an existing account or makes a new one** (owner, 2026-12-26). On aihub, the hub gets
  a new account, and `kir` exists already.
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
| Node | an ordinary account, existing or new | the node's TLS key | yes, as that account |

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

### 5. Install a new hub, and choose the accounts

The setup takes an existing account or makes a new one (owner, 2026-12-26). The same pair of flags works for a hub and
for a single-user node:

| Flag | Meaning |
|---|---|
| `--user <name>` | Use this account. It must exist, as in step 2. |
| `--create-user <name>` | Make this account, then use it. If it exists already, the setup stops, so that a typing error never takes over somebody's account. |

```sh
# The hub, in a new account:
sudo deploy/install-binary.sh --service --hub-only --create-user claude-rc-hub <binary>
# A node on the same machine, in a new account for the sessions:
sudo deploy/install-binary.sh --service --node --create-user <name> <binary>
```

`--hub-only` without either flag makes `claude-rc-hub`, or uses it if an earlier run made it. The two flags together
are refused.

A new account gets its own group, a home with mode 700, a locked password and no other group: no `sudo`, `docker` or
`lxd`. A hub account is a system account without a login shell. A node account gets `/bin/bash`, because sessions run
commands in it. After the setup, the owner signs in to Claude once as the node account, and adds what the sessions
need, such as Git and `gh` credentials.

The setup refuses root, a bad account name, and one account for both the hub and a node on the same machine. For an
existing account, it warns about each way to root that it finds: the groups `sudo`, `wheel`, `docker` and `lxd`, and
`NOPASSWD` lines in `sudo -l -U <name>`. It does not change them.

`--hub-only` installs the hub in the step 2 layout, writes `local_node = "none"` and enables linger. Step 2's
installer refuses a hub with `--user`. That refusal stays for a hub that runs sessions. To pair the node, use
`claude-rc host add` with the URL `https://127.0.0.1:<port>`.

### 6. Move an existing hub: `hub split`

A root command, run once on the hub machine:

```sh
sudo claude-rc-launcher hub split --node-id aihub --node-user kir [--dry-run]
```

| Flag | Meaning |
|---|---|
| `--node-user <name>` or `--create-node-user <name>` | The account of the sessions, existing or new. One of them is required. |
| `--hub-user <name>` or `--create-hub-user <name>` | The account of the hub. Default: a new `claude-rc-hub`. |

The rules for accounts are those of section 5. On aihub, this makes `claude-rc-hub` for the hub and uses the existing
account `kir` for the sessions.

It stops the hub service, then:

1. makes the accounts that do not exist yet, and enables linger for both;
2. moves the hub parts of `/etc/claude-rc-launcher/config.toml` and the hub state from `/var/lib/claude-rc-launcher`
   into the hub account's layout, sets `local_node = "none"`, and makes them mode 600, owned by the hub account;
3. writes the node's config in the node account's layout from the same file: `mode = "node"`, the old `[instance]`
   with `scope = "user"`, `tls.names = ["127.0.0.1"]` and the hub's public key under `[[node_auth.hub_key]]`;
4. renames `local` to the node id in the six hub state files, and writes the node's pin once the node has made its
   certificate;
5. installs both user units and a private copy of the binary for each account, starts the node, then the hub;
6. keeps a backup of every file it changed, and prints the commands that undo the move. The undo leaves new accounts
   in place, because their homes can hold work by then.

`--dry-run` prints each step and changes nothing. Active SSH grants end, as on any restart.

What the command does not do:

- **Old session units.** The embedded node's units stay in `/etc/systemd/system`. As in step 2, they must stop
  before the new node starts the same folders, because Claude serves a folder only once. The command lists them and
  prints the commands that stop and remove them.
- **Root sessions.** Sessions that ran as root now run as the node account. Anything that needs root goes through
  `claude-rc sudo` with a phone approval.

- **Project folders.** An ordinary account cannot read root's files, and `/root` is closed to it. On aihub, the session
  folders are under `/root` (`/root/claude/projects/...`, `/root/git/...`). The command lists every folder of an
  existing session that the node account cannot read and write, and prints the commands that move it into the
  account's home and change its owner. The owner runs them, because other programs can use the same folders.
- **Claude's own data.** The sign-in, settings and transcripts in `/root/.claude` stay with root. Transcripts are
  stored by folder path, so a session whose folder moves starts without its old history unless the owner copies it.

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
- `deploy/install-binary.sh`: `--hub-only`, and `--create-user` for a hub and for a node.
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

1. **Do aihub's sessions run as `kir`?** The account exists there. If `kir` can become root on aihub (a `docker`,
   `lxd` or `sudo` group, or `NOPASSWD` lines), a session can still read the hub key, so those rights must go first,
   or the sessions get a new account.
