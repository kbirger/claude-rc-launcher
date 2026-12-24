# Single-user node: a Linux node that runs under a normal account

Status: approved by the owner on 2026-12-23 ("go ahead", with the recommendations), and built in the same pull
request. This is step 2 of [issue 229](https://github.com/kbirger/claude-rc-launcher/issues/229) (run the hub and
nodes without root). Step 1, the run-as policy, was merged in PR 230.

### Answers to the open questions

1. Layout A: the launcher is a user unit.
2. The host of the hand test is still open (kirhub or a VM). The docs keep "not verified on a real host" until then.
3. No `instances prune-system` command: the old system units are removed by hand, as `docs/install.md` describes.

### Changes made while building it

- **The socket folder follows the scope, not the root check.** A user-scope node uses the runtime folder, a
  system-scope node `/run/claude-rc-ssh`. So the folder in a unit depends on the config alone. `LinuxMachine` has
  `sshDir`, and the SSH wiring and the units read the same value.
- **`StateDirectory=` is not used in the user unit.** Older systemd versions put it under `~/.config`. The installer
  sets `state_dir` in the config instead. The unit ships as `deploy/claude-rc-launcher.user.service`.
- **Client copies in user scope:** no client registry (its entries are root installs), only the account's own home,
  and only PATH folders inside that home, so that the update never fails on a root-owned copy.
- **`elevate status` does not check the service user's line.** The node's signer listing reports a missing line, with
  the command that adds it, as "no sudo".
- **No "helper older than the node" item in the web UI.** The update's helper result is `skipped` with the command,
  and the update output shows it as a log line. A UI item can follow if the skew turns out to matter.
- **The installer's root steps run a private copy of the binary.** With `--user`, the installed binary belongs to the
  account, and root must not run a file that somebody else can change.
- **`--user` refuses `--interactive`, a hub, root and a bad account name.**

## Intent

Make `instance.scope = "user"` a real, supported way to run a Linux node. The node runs as one ordinary account,
starts sessions only as that account, and needs root only once, at install time. If the node or a session is
compromised, the attacker gets that one account, not the host.

Today user scope starts sessions, but three features break. The docs also mark the mode as "not verified on a real
host":

- **SSH requests:** the control sockets go in `/run/claude-rc-ssh` (`platform/linux/unit.ts:11`). Only root can create
  that folder, so the `mkdir` in `LinuxSshControls.open` fails and every SSH or sudo request from a session fails.
- **Self-update:** `refuseUnlessInstalled` (`platform/linux/update.ts:46`) returns 409 for any scope but `system`. The
  update also expects `/usr/local/bin` and a unit in `/etc/systemd/system`, and only root can write either.
- **Sudo approvers:** `LinuxElevateSigners` refuses `devices list` and `devices apply` unless the service is root
  (`LinuxElevateSigners.ts:61,75`). The Go helper refuses them too (`devices_linux.go:34`). So the hub shows "no
  sudo" for the node, and new approver phones never reach it.

There are smaller gaps as well:

- `refreshDaemonUnits` skips user scope (`LinuxInstances.ts:318`), so the user's own daemon unit is never refreshed.
- The helper update needs root.
- The installer has no user-scope path.

## Goals and anti-goals

Goals:

- A user-scope node where sessions, SSH requests, sudo requests, approver changes and self-update all work.
- After install, it needs no root at run time.
- It is opt-in, so nothing changes for a root node and no `BREAKING CHANGE:` footer is needed.
- It is verified on a real host before the docs drop the "not verified" warning.

Anti-goals:

- **Running sessions as other accounts.** Starting sessions as any account is equivalent to root, so a multi-user node
  stays a root node, limited by `allowed_run_as` from step 1.
- **The hub.** A hub must not run as the account its sessions run as. If it did, sessions could read `hub-key.pem` and
  sign requests to every node. Splitting the hub from its local node is step 3.
- **Windows.** The Windows node already runs as a normal account under WinSW.
- **polkit rules or setuid helpers that would make the node root-equivalent again.**

## Decision 1: the launcher runs as a user unit

There are two ways to run the launcher under an account:

| | A. User unit (recommended) | B. System unit with `User=` |
|---|---|---|
| Unit file | `~/.config/systemd/user/claude-rc-launcher.service`, owned by the account | `/etc/systemd/system/claude-rc-launcher.service`, owned by root |
| Reaching `systemctl --user` | Works as is: `XDG_RUNTIME_DIR` and the user bus are set by the user manager | Needs `XDG_RUNTIME_DIR` set by hand. Not verified (the docs mark it as a risk) |
| Self-update and restart | `systemd-run --user` and `systemctl --user restart`, with no root | Restarting a system unit needs root, or a sudoers line for `systemctl` |
| Start at boot | Linger (`loginctl enable-linger`) starts the user manager at boot | Starts with the system |
| Logs | `journalctl --user -u claude-rc-launcher` | `journalctl -u claude-rc-launcher` |

With A, the node manages every unit it owns (its own and the sessions') in the same user manager. B would need a
sudoers line for `systemctl restart`. A process that can restart its own system unit and change the binary it starts
has a way to run code outside its sandbox, so B gives back part of what step 2 is for.

**Layout under A** (the account is `alice`, home `/home/alice`):

| What | Path |
|---|---|
| Binary | `~/.local/bin/claude-rc-launcher` |
| Unit | `~/.config/systemd/user/claude-rc-launcher.service`, with `WantedBy=default.target` |
| Config | `~/.config/claude-rc-launcher/config.toml`, mode 600 |
| State | `~/.local/state/claude-rc-launcher`, set as `state_dir` in the config. `StateDirectory=` is not used, because older systemd versions put it under `~/.config` in a user unit. |
| SSH and sudo sockets | `$XDG_RUNTIME_DIR/claude-rc-ssh` (see below) |
| Session units | `~/.config/systemd/user`. This is already the default `unit_dir` in user scope. |

A user-scope node that runs as a system unit with `User=` (layout B, the setup the docs describe today) keeps working
as it does now. Its self-update returns 409 with a message that names layout A.

## Decision 2: the SSH and sudo socket folder

The default folder depends on how the node runs:

- **The process runs as root:** `/run/claude-rc-ssh`, unchanged.
- **Otherwise:** `$XDG_RUNTIME_DIR/claude-rc-ssh`. If `XDG_RUNTIME_DIR` is not set, it is `/run/user/<uid>/claude-rc-ssh`.

`/run/user/<uid>` is mode 700 and belongs to the account, and sessions run as the same uid, so they can reach their
sockets.

Today the folder is a constant in three places, and they must use the same value:

- `linuxSshParts` (`wiring.ts:70`);
- the `CLAUDE_RC_CONTROL` line in the session unit (`unit.ts:114`);
- the hub's embedded local node (`dependency-injection/hub.ts:82`).

They will read it from one function, `sshRunDir(isRoot, env)`. There is no new config key. If someone needs a different
folder later, a key can be added then.

The `chmod 0o711` on the top folder stays. Nobody else can enter `/run/user/<uid>` anyway.

## Decision 3: sudo approvers through a narrow sudoers line

The helper reads and writes root-owned files, so `devices list` and `devices apply` still run as root. When the node is
not root, it runs them through `sudo -n`. `elevate install` gets a new flag, `--service-user <name>`, which adds one
line:

```
alice ALL=(root) NOPASSWD: /usr/local/libexec/claude-rc-elevate devices list, /usr/local/libexec/claude-rc-elevate devices apply *
```

This line can only reach what is already signed:

- `devices apply` checks the signature of an existing signer on the ticket (phase 3), so the line does not let anyone
  change the approvers.
- `devices list` prints only public keys and ids.
- `devices remove` stays root-only by hand, so the line leaves it out.

Sessions run as the same account and could run these two commands too. They gain nothing, for the reasons above.

Changes:

- **`LinuxElevateSigners`.** When the node is not root, it runs `sudo -n <helper> devices …` instead of refusing.
  `missing()` reports "the sudoers line for the service user is missing" when `sudo -n -l <helper> devices list` fails,
  instead of "not root".
- **The Go helper.** No change. Under sudo the effective uid is 0, so `devices_linux.go:34` passes.
- **`ElevateInstaller`.** `sudoersText(users, serviceUser?)` adds the line, and `elevate status` checks for it. The
  account name goes through the same `requireAccount` check as session users.

## Decision 4: self-update in user scope

The updater learns two layouts, picked by scope:

| | System (today) | User (new) |
|---|---|---|
| Binary | `/usr/local/bin/claude-rc-launcher` | `<service_home>/.local/bin/claude-rc-launcher` |
| Unit | `/etc/systemd/system/claude-rc-launcher.service` | `<service_home>/.config/systemd/user/claude-rc-launcher.service` |
| Watchdog | `systemd-run --collect …` | `systemd-run --user --collect …` |
| `systemctl` in the watchdog | `systemctl …` | `systemctl --user …` |
| Client registry | `/etc/claude-rc-launcher/installs` | `<service_home>/.config/claude-rc-launcher/installs` |
| A client copy is trusted when | root owns the file and its folder, and only root can write them | the service account owns the file and its folder, and neither group nor others can write them |

Changes:

- `installedservice.ts` gives a `ServiceLayout` for each scope in place of the three constants.
  `refuseUnlessInstalled`, `watchdogScript`, `linuxUpdateEnv.startWatchdog` and `trustedClientCheck` take the layout.
- **The sudo helper.** In user scope the update skips it, with `{status: "skipped", detail: "needs root: sudo
  claude-rc-launcher elevate update"}`. An unprivileged process must not choose the bytes of a root binary. A new root
  command, `claude-rc-launcher elevate update`, installs the helper from the running launcher's own release, using the
  same `installHelper` code. The web UI's update result already shows `detail`.
- **The authentik blueprint step.** It stays as it is. It runs only on the authentik host, which is a hub.

Version skew: after an update, the node can run a newer version than its helper. This already happens on a root node
when the helper download fails, so the node and the helper must keep working across one release of difference. In
user scope this becomes the normal case. To make it visible, `elevate status` and the node's sudo listing report the
helper's `version`, and the web UI shows "helper older than the node" with the `elevate update` command. If a future
release changes the helper's formats in a breaking way, it needs a `MANUAL-UPDATE-NODE:` footer that includes the
`elevate update` step.

## Smaller changes

- **`refreshDaemonUnits` in user scope.** It refreshes only the service account's own daemon unit in `unit_dir`, then
  runs `systemctl --user daemon-reload`. Root nodes are unchanged.
- **`sshd -T` check.** It stays skipped when not root, with the existing "node did not check" note. The sshd drop-in is
  a root step at install time.
- **Managed SSH keys** work for the node's own account, because `~/.ssh` belongs to it. Other accounts are already
  refused by the run-as policy.
- **A startup warning.** In hub mode with `scope = "user"`, the launcher logs that sessions can read the hub key. It does
  not refuse to start, because some setups might use this today.
- **Docs.** The configuration page rewrites "User scope". `install.md` gets a "Single-user node" section, and the
  security page gets a line on what a single-user node does and does not protect.

## Install

`deploy/install-binary.sh --service --node --user <name>`, run once as root:

1. Checks that the account exists and has a home. It does not create the account.
2. Runs `loginctl enable-linger <name>`.
3. As that account (`runuser -u <name>`), installs the binary in `~/.local/bin`, writes the config with
   `scope = "user"` and `service_user = <name>`, writes the user unit and runs `systemctl --user enable --now`.
4. If `--sudo` is also given, runs `elevate install --service-user <name>` (root).
5. Unless `--no-sshd` is given, installs the sshd drop-in, as today.

After this, nothing in the node's normal operation needs root. The only exceptions are a helper update, an sshd drop-in
change and the removal of an approver by hand.

## Moving an existing root node (manual, opt-in)

For example kirhub, if one account is enough there:

1. Stop and disable the root service.
2. Run the installer with `--user <name>`. Before starting the new unit, copy the old state folder
   (`/var/lib/claude-rc-launcher`) to `~/.local/state/claude-rc-launcher` and `chown` it. The node keeps its TLS key,
   so the hub's pin stays valid.
3. Recreate the session units as user units. A start from the web UI writes them in the new `unit_dir`. Delete the old
   system units with `claude-rc-launcher instances prune-system` (a new root command that removes only units with the
   launcher's marker), or by hand.
4. Add `--service-user` to the helper's sudoers file: `sudo claude-rc-launcher elevate install --service-user <name>`.

SSH grants that are active end, as on any restart. The steps go in `docs/install.md`. No commit footer is needed,
because nothing changes unless the owner moves the node.

## Security

What a single-user node protects:

- If the node process or a session is compromised, the attacker gets the account, not root.
- Even a stolen hub key gives only that account on this node. Today it gives root.

What it does not protect:

- Sessions run as the node's own account. A session can read the node's TLS key and config, and change the node's
  binary. This gives no reach beyond the account and this node's entry on the hub. The hub already treats the data a
  node sends as the node's word.
- Sudo approval still gives root for one approved command. That is its purpose, and it is guarded by phone approval as
  today.

## Tests

- `sshRunDir`: root, `XDG_RUNTIME_DIR` set, and `XDG_RUNTIME_DIR` missing. Plus a test that the unit's
  `CLAUDE_RC_CONTROL` line and the SSH wiring agree.
- `LinuxElevateSigners` when not root: runs through `sudo -n`, and reports a missing sudoers line.
- `sudoersText` with and without `serviceUser`, and the `visudo -cf` path in the installer test.
- Updater in user scope: the layout chosen, the refusal messages for layout B, the watchdog command, the client trust
  rule for user-owned files, and the helper reported as skipped.
- `elevate update`: refuses when not root, and installs and rolls back like the update step.
- `refreshDaemonUnits` in user scope: touches only the service account's unit.
- **Hand test on a real host** before the docs drop the warning: linger, a reboot, a session start, an SSH request, a
  sudo request with a phone approval, an approver added from the web, and a self-update with rollback. It needs a
  machine with systemd and a real user manager. aihub is an LXC container, and whether user managers work there is
  unknown. A VM or kirhub fits.

## Open questions for the owner

1. **Layout A or B?** I recommend A, the user unit, for the reasons in decision 1.
2. **Which host gets the hand test?** kirhub (moved for real), or a throwaway VM first?
3. **`instances prune-system`:** add the command, or leave the cleanup of old system units to the manual steps?
