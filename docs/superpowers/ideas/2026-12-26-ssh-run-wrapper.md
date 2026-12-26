# One SSH agent for one command: ideas

Date: 2026-12-26. Status: idea, not decided. The wrapper gave way to a simpler form,
[the agent in the ssh config](#no-wrapper-the-agent-in-the-ssh-config). The doc is an alternative to the standing agent in the spec
[2026-12-25-ssh-standing-agent-design.md](../specs/2026-12-25-ssh-standing-agent-design.md)
([issue 220](https://github.com/kbirger/claude-rc-launcher/issues/220)). The owner proposed the wrapper while reviewing
that spec.

## The problem: who can use a grant

A grant belongs to an instance. A process that can open the instance's agent socket can use the grant. The key stays on
the hub, so nobody can copy it, and a grant works only for the approved target until it ends. The risk is that another
session uses a grant that the owner approved for this one.

| Setup | Can another session use the grant? |
|---|---|
| Sessions of the same instance | Yes. They share the grant by design. |
| Linux, instances under different users, not root | No. File permissions stop it. |
| Linux, instances under the same user, or as root | Yes. |
| Windows | Yes. Every instance runs as the one service user. |

This takes a deliberate step, for example by a session that was hit by prompt injection. In normal use, each `ssh` uses
the agent of its own instance.

Every SSH agent has this property. `ssh-agent` serves each process of the same user that reaches its socket. Other
agents reduce the risk at the moment of use: `ssh-add -c` asks each time, and hardware keys need a touch.

### Why hiding the socket is not enough

The spec puts sockets with random names in a folder that only root can list. A process of the same user can still find
or reach a socket:

- `/proc/net/unix` lists the path of each Unix socket.
- `/proc/<pid>/environ` holds `SSH_AUTH_SOCK`.
- `/proc/<pid>/root/` leads into the mount namespace of the other process.

On Windows, every process can list the named pipes.

### Why there is no agent per session

`claude remote-control` starts the sessions, not the launcher. All of them get the environment of the instance. So the
launcher has no place to give each session its own socket.

## The idea: a wrapper

```sh
claude-rc ssh run -- ./your_script.sh
```

1. The wrapper asks the node for an agent. The node opens a new socket with a random name.
2. The command starts with `SSH_AUTH_SOCK` set to that socket. Only the command and its children get the variable.
3. The agent knows the host of each connection from `session-bind@openssh.com`, as in the spec. The first login to a
   target opens the approval on the phone. So the wrapper needs no target name.
4. The command ends. The node closes the socket, and the grants of the run end.

It works like `ssh-agent bash -c '...'`, with one difference: that form loads the private key into the temporary agent.
Here the agent only forwards each signature to the hub.

`git`, `scp`, `rsync`, Ansible and scripts work in the normal way inside the wrapper. A session has to remember the
prefix. The `ssh-access` skill can teach that, and a command without it fails and can run again.

### The grant must end with the run

A short-lived socket alone does not help. If the grant stays open, a session of the same user can open the control
channel of the other instance, start its own `ssh run` in that name, and use the open grant without a prompt.

| Design | Approvals | When a session of the same user can use the grant |
|---|---|---|
| Standing agent (the spec) | One for each time window | The whole window |
| Wrapper, the grant stays open | One for each time window | The whole window, through the control channel |
| Wrapper, the grant ends with the run | One for each target in each run | Only while the command runs |

The cost is more approvals when a session explores a host with many small commands. For a long job, one script in one
run needs one approval for each target. A target could allow a time window, with the wider exposure.

## Isolation while the command runs

Landlock, mount namespaces and AppArmor or SELinux limit the process that they apply to. The wrapper controls the
command, but the process to stop is the other session.

| Mechanism | Does it stop the other session? |
|---|---|
| Landlock on the command | No. It limits the command only. Rules for connections to socket files also need Landlock ABI 9 or newer. |
| Mount namespace for the command | Not alone. It hides the path, but `/proc/<pid>/root/` leads to it. |
| AppArmor or SELinux | Only with a profile for the sessions, which an admin installs on each machine. |
| **A primary group for each run** | **Yes, for sessions that are not root.** |

### A group for each run

The command runs as the same user, with a primary group of its own. The socket belongs to root and that group, with
mode 660. Two kernel rules then protect it:

- Only a process in the group can connect to the socket.
- The kernel allows access to another process only if the user **and the primary group** match
  (`__ptrace_may_access` in `kernel/ptrace.c`), or with `CAP_SYS_PTRACE`.

Tested on 2026-12-26 on Linux 6.18, without Yama, with two processes of one user that is not root and has no
capabilities:

| The other process tries to | Same group | The command has its own group |
|---|---|---|
| Connect to the socket | allowed | denied |
| Read `/proc/<pid>/environ` | allowed | denied |
| List `/proc/<pid>/root/` | allowed | denied |
| Open `/proc/<pid>/mem` | allowed | denied |
| Find the path in `/proc/net/unix` | allowed | allowed, but it cannot connect |

The command itself could still connect and use its own files. The test covered plain processes. It did not cover a
real `claude` session, `ssh`, or two wrapped runs at the same time.

#### Where the group comes from

A group is a number to the kernel. It needs no entry in `/etc/group`. There are two ways to give one out:

| | One group for each instance | One group for each run |
|---|---|---|
| Made | Once, with the instance. The unit gets `Group=<number>`. | By the node at the start of each run, from a reserved range |
| Separates instances of one user | Yes, also for the control channel | Only the socket of a run. Another instance can still ask in the wrong name, and the owner gets a prompt. |
| Separates sessions of one instance | No | Yes |
| Who sets it | systemd, when it starts the unit | The node, for example with `systemd-run --uid --gid --pipe --wait` |
| Files that get the group | Everything that the instance makes | What the run makes |

The normal group of the user stays as a second group (`SupplementaryGroups=`), so the files of the user stay readable.
A number for a run must not be used again while a process or a setgid file with it can exist, so the node counts up
through a large range. `systemd-run` also puts the run in a cgroup of its own, so the node can see and stop children
that stay behind. Neither way was tried with systemd yet.

The two can be used together. The group for each instance is the smaller step and also helps the standing agent and
today's grants.

Limits:

- **It needs root to set the group.** A root node can do it. A single-user node, such as kirhub, needs a small helper
  that root installs.
- **It does not stop a root session, or a user who can become root.** aihub runs its sessions as root today. An account
  with passwordless `sudo` for the wrong commands, or in the `docker` or `lxd` group, can become root. This is the case
  for the account of kirhub today.
- **The numbers must be outside the ranges in `/etc/subgid`.** A user can take each group number of its own range with
  `newgidmap`, for rootless containers. Else a session cannot choose its group: that needs `CAP_SETGID`. By default,
  `systemd-run --gid` needs admin authorization, and `systemd-run --user` has only the rights of the user.
- **A session of the same user can still change files that the command reads**, such as the script or `~/.ssh/config`,
  and so run its own code inside the run.
- **Files that the command makes** can get the group of the run. The normal group must stay as a second group, and the
  file ownership needs a solution.
- **It is for Linux only.** Windows needs a mechanism of its own.

Separate users for the instances (the run-as policy of issue 229) stay the strongest isolation on Linux.

## Compared with the standing agent

- The unit needs no `SSH_AUTH_SOCK`, so running instances need no restart.
- The managed ssh config of the spec (Decision 6) is still needed: `ssh` checks the host key before it uses the agent.
- The binding check, the login data check on the hub and the prompt limits of the spec stay useful.
- `instance.ssh_auth_sock` stays as it is outside a run. Inside a run, the agent passes other hosts on, as in the spec.

## No root for the node

The owner said on 2026-12-26 that neither the hub nor a node will run as root in the future. What needs root goes
through sudoers. This changes the group option:

- The node and the user's own systemd cannot set a group. A small root helper with a sudoers line would have to do it.
- A sudoers line is for an account. If the sessions run as the account of the node, each session can use the helper
  too. So the helper must be safe for each caller. A line for `systemd-run` would give root to each session.
- With a shared account, a session can also read the files of the node and replace its binary. It can then use each
  open grant. A group on the socket does not stop that.

So the account is the border. Sessions under the account of the node are one trust zone with it. Real separation needs
an account for the node that is not the account of the sessions, and a narrow root helper that starts them.

## The accounts decision

The owner decided on 2026-12-26: a node shares an account with its sessions, and only the hub gets its own account. So
everything under the account of a node is one trust zone, and the groups are dropped.

No SSH design can then keep one session from the grant of another. The choice is how long a grant stays usable against
how often the owner has to approve. The owner's sessions mostly explore hosts with many small commands. A grant that
ends with each command would ask too often. A grant can end when it is idle: about 5 minutes after the last login, and
after 60 minutes at most.

## No wrapper: the agent in the ssh config

`IdentityAgent` in an ssh config names the agent for one host. So an included file can point each target at the agent of
the instance, only inside a session:

```text
Match originalhost router exec "test x$CLAUDE_RC_SSH_AGENT != x"
  HostName 192.168.1.1
  User admin
  IdentityAgent $CLAUDE_RC_SSH_AGENT
```

The unit sets `CLAUDE_RC_SSH_AGENT`. `SSH_AUTH_SOCK` does not change.

Tested on 2026-12-26 with OpenSSH 9.6p1, a local `sshd` and two stand-in agents that only logged the requests:

- `ssh`, `scp` and `git` to the target used the agent of the instance. It got `session-bind@openssh.com` before the
  list request.
- `ssh` to another host used the agent in `SSH_AUTH_SOCK`, inside and outside a session.
- Without the variable, the block did not apply, and the user's own entry with the same name did.

Not tested: a login that succeeds, `rsync`, Ansible and Windows, where the `exec` test needs another command.

What this changes in the spec: no change of `SSH_AUTH_SOCK`, and no pass-through to an upstream agent. The `Include`
line in `~/.ssh/config` stays.

**An error in the included file stops every `ssh` of the account.** Two forms failed in the test: `\"` inside the `exec`
text, and `IdentityAgent ${CLAUDE_RC_SSH_AGENT}` with braces when the variable has no value, also for other hosts. The
form `$NAME` without braces works. The node must check a new file with `ssh -G`, with and without the variable, before
it replaces the old one.

## Suggested direction

1. A standing agent for each instance, reached through the included config. No wrapper.
2. A grant that ends when it is idle, with a fixed limit. For sensitive targets, a grant for one login.

## Open questions

1. May the launcher add the `Include` line to `~/.ssh/config`?
2. Are 5 idle minutes and a limit of 60 minutes right?
