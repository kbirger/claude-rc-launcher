# Hub and node without root: a service account and a root helper behind sudoers

Status: draft for the owner's review, revised 2026-12-26. This is step 3 of
[issue 229](https://github.com/kbirger/claude-rc-launcher/issues/229) (run the hub and nodes without root). Step 1,
the run-as policy, was merged in PR 230. Step 2, single-user nodes, was merged in PR 231. Both shipped in v0.46.0.

### What changed in this revision

The first draft (2026-12-25) kept a root node on the hub machine and moved the hub into its own account. On
2026-12-26 the owner set the direction: neither the node nor the hub runs as root, and what needs root goes through
sudoers. This revision follows that:

- **No split.** The hub and its local node stay one process. The process runs as a service account, so the network
  process is unprivileged without a second process. The first draft's choices about the host id `local` and a
  `hub split` command are gone.
- **The root steps of a multi-user node move into the root helper** (`claude-rc-elevate`), behind one sudoers line.
  The helper checks each step against a root-owned policy file.
- **The launcher updates itself** with the user layout of step 2. The helper is updated by root.
- **Maintenance grants** still run their ssh on the node through the route agreed with the issue 220 thread. With
  one process this is a small change, and it keeps the hub from running ssh with grant keys.

## Intent

The launcher, as hub or as node, runs as one ordinary account and never as root. Root steps go through
`sudo -n claude-rc-elevate <step>`, where a root-owned policy limits them. If the launcher is compromised, the
attacker gets its account and what the policy allows, not root, unless the owner put `root` into the policy.

## Accounts

Two layouts, chosen at install:

| Layout | Launcher account | Sessions run as | Use |
|---|---|---|---|
| **Single-user** (step 2, shipped) | the person's account, for example `kir` | the same account | one person, one account |
| **Service account** (this step) | a system account, `claude-rc` | the accounts in the policy, never `claude-rc` | a hub, or several accounts on one machine |

In the single-user layout, a session can read the launcher's files and replace its binary, and the sudoers line of
the launcher applies to the sessions too. That is acceptable there, because the line allows only `devices list` and
`devices apply`, which check signatures themselves.

In the service-account layout, the hub key, the vault, push keys and the launcher binary belong to `claude-rc`. No
session runs as `claude-rc`, and the helper refuses to start one. A session as `alice` can therefore not read the hub
key, which would give it every node.

## The policy file

`/etc/claude-rc-elevate/policy.json`, owned by root, mode 644. The launcher cannot change it.

```json
{
  "service_user": "claude-rc",
  "run_as": ["alice", "bob"],
  "claude_bin": "/usr/local/bin/claude"
}
```

- `run_as` is the ceiling of accounts the helper starts sessions as. It is the root-owned twin of the node's
  `allowed_run_as` (step 1). The node keeps its own key for its UI. The helper enforces this file only.
- `root` is allowed only if the owner writes it in `run_as`. aihub, which runs root sessions today, would need it.
  Then a launcher compromise still gives root, as today, but only by starting a session that the audit log records.
- `elevate install --service-user claude-rc --run-as alice,bob` writes the file and the sudoers line.

## Root steps through the helper

One sudoers line for the service account:

```
claude-rc ALL=(root) NOPASSWD: /usr/local/libexec/claude-rc-elevate node *
```

New helper subcommands under `node`. Each one checks its arguments against the policy and never takes a path, a unit
text or a command line from the launcher:

| Step | Today (root node) | Helper subcommand |
|---|---|---|
| Write, start, stop and remove a session unit | `LinuxInstances` writes `/etc/systemd/system/claude-rc-<id>.service` and runs `systemctl` | `node unit apply <id>` reads a JSON spec on stdin (folder, account, settings), checks the account against `run_as` and the folder against the account's home or the node's roots, and renders the unit from its own template. `node unit start|stop|remove <id>` only touches units with the `# managed-by: claude-rc-launcher` marker. |
| The daemon unit of an account | `ensureDaemon` | `node daemon apply <account>` |
| Commands as a session account: git, gh, clone, `claude daemon status`, skill deploy, trust and rule edits, reads of `~/.claude.json` and `~/.claude/projects` | `setpriv` as root | `node as <account> <op>` runs the launcher binary as the account (`setpriv`, clean environment) with a fixed list of ops. |
| SSH control folders for a session account | `mkdir` and `chown` under `/run/claude-rc-ssh` | `RuntimeDirectory=claude-rc-ssh` in the launcher's unit, plus `node sshdir <id> <account>` for the per-instance folder's group or owner. |
| Managed SSH keys for another account | writes `authorized_keys` | an op of `node as <account>` |
| Sudo signer list and apply | already done in step 2 | `devices list`, `devices apply` |
| sshd drop-in | root CLI step | unchanged, root CLI step |

On `node as`: the launcher binary belongs to the service account, so the service account could replace it and run
any code as `alice`. That gives no more than it already has, because it can start a session as `alice`, and a
session runs any code. The ceiling is `run_as`. The helper never runs the binary as root through `node as`, even when
`root` is in `run_as`: root sessions go only through `node unit`.

**The per-instance SSH folder** (agreed with the issue 220 thread on 2026-12-26). A non-root launcher cannot chown
a socket to the session account, so access comes from the group. `node sshdir <id> <account>` makes the folder owned
by `claude-rc`, with the instance's group and mode `2750`. A socket that the launcher creates there inherits the
group, and the launcher sets it to `660`. The session can enter the folder and connect, but cannot create, replace or
delete anything in it. This works for the control socket and for the agent socket of either issue 220 design.

**The instance's group.** Without a per-instance group, it is the account's primary group, and anyone else in that
group gets access too. The issue 220 thread proposes a per-instance group: `Group=<number>` in the helper's unit
template, with the account's normal group in `SupplementaryGroups=`, and `sshdir` using the same number. It keeps
apart two instances under one account (the kernel then refuses connect and `/proc/<pid>/environ`, `root` and `mem`
between them). The number comes from the helper's own reserved range, never from the caller, and stays outside the
`/etc/subgid` ranges. This design leaves room for it and does not add it.

## Updates

- **The launcher** uses the user layout of step 2. The service account owns the binary, and the unit runs as a user
  unit of `claude-rc` with linger, or as a system unit with `User=claude-rc`. See the open question below.
- **The helper** is a root binary. The launcher never writes it. `sudo claude-rc-elevate update` or
  `sudo <launcher> elevate update` updates it, as in step 2, and the update result says `skipped` with that command.

## Maintenance grants

As agreed with the issue 220 thread on 2026-12-25, a node route `POST /api/ssh/grants/:id/run` runs one provisioner
command for an active maintenance grant, with the grant's own socket, a clean environment and the same limits as
today. The hub's `SshService.runStep` calls it instead of starting `ssh` itself. With one process, the hub machine's
node answers the route in process. Nothing else about SSH grants changes here.

## The hub unit

With the service-account layout, the launcher's unit can drop all capabilities:

```ini
[Service]
User=claude-rc
NoNewPrivileges=no            # sudo needs it; see below
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/claude-rc-launcher /run/claude-rc-ssh
ProtectHome=read-only
PrivateTmp=yes
RuntimeDirectory=claude-rc-ssh
```

`NoNewPrivileges=yes` would break sudo, which is how the launcher reaches the helper, so it stays off. An empty
`CapabilityBoundingSet=` would block the helper too, because sudo runs it inside the same bounding set. So the unit
keeps the default bounding set, and the hardening comes from `ProtectSystem`, `ProtectHome` and the account.
`ProtectHome=read-only` lets the launcher read nothing it cannot read as `claude-rc` anyway, and the helper writes
homes as the account.

## Move an existing root node or hub (aihub)

By hand, as for step 2, documented in `docs/install.md`:

1. Stop the service.
2. Create `claude-rc`, chown `/var/lib/claude-rc-launcher` and `/etc/claude-rc-launcher` to it.
3. `elevate install --service-user claude-rc --run-as <accounts>`, which writes the policy file and the sudoers line.
4. Install the new unit and start it.
5. The old session units keep their names. The helper adopts units with the marker, so no session needs a restart.

Nothing keyed on `local` changes. Remote nodes need no change.

## What changes for the code

- `platform/linux/LinuxInstances.ts`, `UnitReplacement.ts`, `daemonunit.ts`, `asuser.ts`, `background.ts`,
  `ownedir.ts`, `ManagedKeyInstaller.ts`: a `RootSteps` part with two implementations, "I am root" (today) and
  "through the helper". `wiring.ts` picks one at start.
- `elevate/` (Go): the `node` subcommands, the policy file, the unit template, tests with the Go vectors.
- `ssh/`: the maintenance route.
- `deploy/`: the service-account unit and installer flags.
- Windows: no change. Its node already runs as a normal user, with the elevate service for root steps.

## Footers and compatibility

Opt-in. A root node keeps working as today. No `BREAKING CHANGE`. Making the service account the only layout later
is breaking, with `MANUAL-UPDATE` steps.

## Open questions for the owner

1. **Root sessions on aihub:** allow `root` in `run_as` there (a compromise can still reach root, but only through a
   recorded session start), or move aihub's sessions to ordinary accounts?
2. **Launcher unit:** a system unit with `User=claude-rc` (recommended: systemd hardening options work, no linger), or
   a user unit of `claude-rc` (as step 2, so the step 2 updater works unchanged)? The system unit needs the updater
   to restart it through the helper (`node restart-self`).
3. **Helper template for units:** the helper renders session units itself (recommended: the launcher cannot inject
   an `ExecStart`), or checks a unit text that the launcher sends?
4. **Single-user nodes:** keep them as the simple layout (recommended), or move every node to a service account?
