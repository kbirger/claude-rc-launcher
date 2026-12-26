# Hub without root: the hub in its own account, the hub machine's sessions in a single-user node

Status: approved for the build by the owner on 2026-12-26, and built in PR 238. This is step 3 of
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
- **No move command** (owner, 2026-12-26: "migrating aihub's sessions and instances is out of scope. Creation of
  necessary users makes sense"). The setup makes accounts. It does not move an existing hub, its state or its sessions.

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
| `"none"` | The hub builds no local node: no instances, no session catalog, no SSH control sockets, no sudo signer router, no daemon refresh and no local announce. |

The host `local` stays, as the hub process only: `GET /api/hosts` gives it `hubOnly: true` and `sessions: false`, and
`/api/hosts/local` serves its version and its update. Every other route below it answers 404 "this hub runs no sessions
of its own: choose a node". So the update banner, the update record and `claude-rc update --all-nodes`, which all know
the hub as `local`, work unchanged. The web page leaves the host out of the session views and of the New dialog.

The rest of the config describes the account of the process, because the update works in its home: root gives the scope
`system`, any other account the scope `user`. The hub refuses `"none"` together with an `[instance]` table, so
that a config that expects local sessions fails loudly.

`USER_SCOPE_HUB_WARNING` (the warning about a hub that runs sessions as its own account) does not fire with `"none"`.

### 2. The hub machine's node

It is a single-user node, exactly as PR 231 built: a user unit of its account, with linger, the binary in
`~/.local/bin`, the config in `~/.config/claude-rc-launcher`. The hub pairs with it like any node, over
`https://127.0.0.1:<port>` with its certificate pinned and Hub-Proof, under a real host id such as `aihub`.

The id `local` stays reserved and means only "the embedded node". A real id means the node takes the code path of
every remote node, and its events pass the node-stream checks of `StreamEventRouter`.

A new hub has no state for `local`. An existing hub that changes to `"none"` keeps its old entries for `local`, and
nothing renames them.

### 3. Maintenance grants run on the node

Today the hub runs `ssh -F <config>` itself (`ssh/hub/maintenance.ts`, `SshService.runStep`), against the agent
socket and the config that the embedded node wrote. A hub in another account cannot read those files, and should not
run ssh with a grant key.

New node route `POST /api/ssh/grants/:id/run` with `{ command }`. The node checks that the grant exists, is a
maintenance grant and that the command is one of the provisioner script. It runs one provisioner command with the same `sshArgs`, the
same clean environment and the same output limits as today, with the grant's own socket and never an instance's
agent, and returns `{ code, stdout, stderr }`. The hub's `runStep` calls this route for every
maintenance node but `local`. An embedded hub still runs `ssh` itself, so nothing changes for it. This was agreed with the issue 220 thread on 2026-12-25, and its later drafts keep it.

`MaintenancePlanner` uses a configurable node instead of `local`: hub key `ssh.maintenance_node`, default `local` with
the embedded node. With `"none"` there is no default, and a maintenance request without the key gets a 409 that names it.

On a single-user node, the sessions share the account of the node, so a session can use the socket of a maintenance grant
while it lasts (one minute at most). The cap on the signatures of the grant limits this. A node with no sessions of its
own, or one whose sessions are trusted, is the best choice.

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
as `claude-rc-hub`, and its home is mode 700. The unit still sets what works for a user unit (`NoNewPrivileges=yes`). The hub needs no sudo, so `NoNewPrivileges=yes` is safe there.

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
`lxd`. A hub account is a system account without a login shell, with a user number that no running process has, because
a container without user namespaces shares the user numbers of the machine. A node account gets `/bin/bash`, because sessions run
commands in it. After the setup, the owner signs in to Claude once as the node account, and adds what the sessions
need, such as Git and `gh` credentials.

The setup refuses root, a bad account name, and one account for both the hub and a node on the same machine. For an
existing account, it warns about each way to root that it finds: the groups `sudo`, `wheel`, `docker` and `lxd`, and
`NOPASSWD` lines in `sudo -l -U <name>`. It does not change them.

`--hub-only` installs the hub in the step 2 layout, writes `local_node = "none"` and enables linger. Step 2's
installer refuses a hub with `--user`. That refusal stays for a hub that runs sessions. If a hub runs as a system
service on the machine, the setup installs the new hub and does not start it. To pair the node, use
`claude-rc host add` with the URL `https://127.0.0.1:<port>`.

### 6. What changes for the code

- `dependency-injection/hub.ts`: build the local parts only for `"embedded"`.
- `hosts/`: the `hubOnly` entry, and lists without a part for `local`.
- `web/`: the session views and the New dialog without the hub, and the maintenance node by its name.
- `ssh/hub/SshService.ts`, `MaintenancePlanner.ts`, `ssh/node`: the maintenance route.
- `config/`: `local_node`, `ssh.maintenance_node`.
- `deploy/install-binary.sh`: `--hub-only`, and `--create-user` for a hub and for a node.
- Windows: no change. A Windows machine is never a hub.

## Footers and compatibility

Opt-in: `local_node` defaults to `"embedded"`, so no `BREAKING CHANGE` and no `MANUAL-UPDATE` footer. Remote nodes
need no update for the hub to use `"none"`, except that a node used as `ssh.maintenance_node` needs this release for
the maintenance route. A later release can make `"none"` the default and remove the embedded mode. That one is
breaking, and it needs a way to move an existing hub.

## Hand test

Done on aihub on 2026-12-26 with a temporary hub and node, except the login, a signed-in session, SSH requests of a session,
a sudo approval and a real reboot. On a machine with systemd: `--hub-only` for the hub, and `--node --user` or `--create-user` for the node. Then check:

- login;
- sessions on the node of the same machine and on the other nodes;
- an SSH request, and a maintenance grant;
- a sudo approval;
- a hub update and its rollback, and a node update;
- a reboot, which starts both through linger.
