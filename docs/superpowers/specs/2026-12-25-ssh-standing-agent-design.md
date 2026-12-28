# SSH access that asks on the first connection

Status: approved by the owner on 2026-12-26. The plan is
[2026-12-26-ssh-connect-access.md](../plans/2026-12-26-ssh-connect-access.md). Tracks
[issue 220](https://github.com/kbirger/claude-rc-launcher/issues/220). Read with the
[SSH delegation design](2026-11-23-ssh-delegation-design.md) and [the user guide](../../ssh-delegation.md). The
options that were dropped, and why, are in [the idea doc](../ideas/2026-12-26-ssh-run-wrapper.md).

What the owner agreed to:

- A node shares an account with its sessions. Only the hub has its own account (issue 229).
- Sessions reach a target through an included ssh config, by its name or by its account and address.
- An account and address that is a target needs an approval, also when the session has a key of its own for it.
- Today's flow, `claude-rc ssh request` and then `ssh -F`, stays for a while.

## Intent

Today a session reaches a target in two steps. It runs `claude-rc ssh request <target>` and waits for the owner. Then it
runs the printed `ssh -F <config> <target>`. Tools that run `ssh` themselves, such as `git`, `rsync` and Ansible, need
extra flags.

With this design, a session runs `ssh router`. The first login opens the approval on the owner's phone and waits. Later
logins use the same grant, until the approved time ends. The hub stays the only signer, and the key never leaves it.

The owner's sessions mostly explore a host with many small commands. So one approval covers all logins to a
target for the approved time, as today.

## Why this is possible now

The 2026-11-23 design says that a sign request does not name the target host, so no agent can tie a key to a host. That
was true of the base agent protocol. Since OpenSSH 8.9 (February 2022) the client sends the
[`session-bind@openssh.com`](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.agent) message right
after the key exchange. It sends this before it asks the agent for keys (`get_agent_identities` in `sshconnect2.c`). The
message holds:

- the host key of the server,
- the session identifier (the exchange hash of the key exchange),
- the server's signature over the session identifier, made with that host key,
- a flag that says whether the agent connection is for login or for forwarding.

The client then signs the login on the same agent connection: `get_agent_identities` opens one agent connection, binds
it, lists the keys on it, and `ssh_agent_sign` uses the same connection. The client also sends the binding when the
agent comes from `IdentityAgent`, because `ssh` turns that option into `SSH_AUTH_SOCK` before it connects. A client
ignores a failed bind, so an agent may refuse one safely. The data that it asks the agent to sign starts with the
same session identifier, and it names the account. With `publickey-hostbound-v00@openssh.com`, which OpenSSH prefers when
the server offers it, the data also names the server host key.

So the agent knows which server the connection is for before it lists any key. The signature over the session
identifier is proof: only a server that holds the private host key can make it. A signature for one session is useless
in any other session.

## Goals

- `ssh <target>`, `git`, `scp`, `rsync` and Ansible reach a target with no `claude-rc` step and no extra flags.
- Every grant needs the owner's approval with an unlock, as today.
- The private key stays on the hub.
- The hub signs only a login to the pinned host, for the account of the target.
- Other hosts, and the agent that the account already uses, work as before.
- The owner's own shell works as before.

## Anti-goals

If any of these happens, the design failed:

- A signature from the hub without an approved, active grant.
- A signature for a server whose host key is not the pinned one.
- A change that breaks today's flow.
- A generated file that breaks `ssh` for the account.

## Non-goals

- To keep one session from the grant of another session on the same node. Read [Security](#security).
- To end SSH connections that are open when a grant ends. As today, only new logins stop.
- Limits on the number of prompts. The owner left them out of scope on 2026-12-26. Logins that wait at the same time
  still share one request (Decision 3).
- Clients that do not read the ssh config or do not send the binding: OpenSSH older than 8.9, Dropbear's `dbclient`,
  paramiko and Go's `x/crypto/ssh`. They keep today's flow.
- Test grants and maintenance grants. They keep their own agent and files. Issue 229 moves the maintenance run to
  `/api/ssh/grants/:id/run`, and this design does not touch it.

## The flow

```mermaid
sequenceDiagram
  autonumber
  participant S as ssh in the session
  participant A as Agent of the instance (node)
  participant H as Hub
  participant P as Owner's phone
  participant T as Target
  S->>S: The included config names the address, the account and the agent
  S->>T: Key exchange. ssh checks the pinned host key.
  S->>A: session-bind: host key, session id, signature
  S->>A: List keys
  A-->>S: The public key of the targets with this host key
  S->>A: Sign the login data
  opt No active grant for this instance and target
    A->>H: ssh.request with trigger "connect"
    H-->>P: Push message
    P->>H: Approve and unlock
    H->>A: POST /grants with trigger "connect"
  end
  A->>H: ssh.sign with the binding
  H->>H: Check the grant, the binding and the login data
  H-->>A: Signature
  A-->>S: Signature
  S->>T: Login
```

`ssh` keeps its connection to the target open while the agent waits. The server sets the limit: 120 seconds by default
for OpenSSH (`LoginGraceTime`). `ssh` does not notice that limit while it waits for its agent. So the agent gives up
after 115 seconds, and this login fails. The request still waits for 10 minutes, and
an approval in that time makes the grant. The next login then works at once.

## Decision 1: an included ssh config

The node writes these files for the account of its sessions:

| File                               | Content                            |
| ---------------------------------- | ---------------------------------- |
| `~/.ssh/config.claude-rc`          | The blocks of the targets          |
| `~/.ssh/claude-rc/known_hosts`     | The pinned host key of each target |
| `~/.ssh/claude-rc/<target id>.pub` | The public key of each target      |

They hold no secret. The node also puts one line at the top of `~/.ssh/config`:

```text
Include ~/.ssh/config.claude-rc
```

The line must be at the top, because `ssh` uses the first value that it finds for most options.

Each `ready` target of the node gets a block:

```text
Match originalhost router exec "test x$CLAUDE_RC_SSH_AGENT != x"
  HostName 192.168.1.1
  Port 22
  User admin
  IdentityAgent $CLAUDE_RC_SSH_AGENT
  IdentityFile ~/.ssh/claude-rc/router.pub
  IdentitiesOnly yes
  HostKeyAlgorithms ssh-ed25519
  UserKnownHostsFile ~/.ssh/claude-rc/known_hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  ControlMaster no
  ControlPath none
```

- **`Match`** applies the block only when the command names the target and runs inside a session. The unit of an
  instance sets `CLAUDE_RC_SSH_AGENT` (Decision 2). In the owner's own shell the block does not apply, and an entry of
  the owner with the same name does.
- **`IdentityAgent`** names the agent for this target only. `SSH_AUTH_SOCK` does not change. So every other host uses
  the agent that it used before, and the agent of the instance never has to pass a request on.
- **`IdentityFile`** names the key that `ssh` may offer. With `IdentitiesOnly yes`, `ssh` ignores a key of an agent that
  no `IdentityFile` names.
- **`HostKeyAlgorithms`** is the type of the pinned key. Else `ssh` could pick another key of the server. For an
  `ssh-rsa` key the value is `rsa-sha2-512,rsa-sha2-256`.
- **`ControlMaster no`** and **`ControlPath none`** keep `ssh` from sharing a connection that outlives the grant. Flags
  on the command line win over the file. Ansible sets such flags by default (`ControlPersist=60s`), so its connections
  can stay open for a minute after the last task. The user guide says this.

### By account and address

A second block with the same options has this first line:

```text
Match originalhost 192.168.1.1 user admin exec "test x$CLAUDE_RC_SSH_AGENT != x"
```

It covers a git remote, a script or an inventory that names the address. `root@192.168.1.1` does not match. A plain
`192.168.1.1` matches only if the local account has the same name as the account of the target. If a session logs in to
that account with a key of its own today, it needs an approval after this change. The release notes and the user guide
say this.

The node leaves this block out in two cases, and logs one line:

- Two targets have the same address and account, for example on two ports.
- The account has a character other than letters, digits, `.`, `_`, `-`, `+` and `@`. `Match` reads `*`, `?`, `!` and
  `,` as patterns.

### Writing the files safely

An error in the included file stops every `ssh` command of the account, for all hosts. This happened twice in the tests
of this design. So:

- The node writes a new file under a temporary name and checks it with `ssh -F <file> -G`. It checks each target by its
  name and by `<account>@<address>`, with the variable set and not set, and one host that is not a target. With the
  variable set, the output must name the agent and the address. This also finds a block that never applies, for example
  because the shell of the account is `nologin`. If a check fails, the node keeps the old file and logs the error.
- The owner of the file is the account, and only the account can write to it. Else `ssh` refuses it, and `ssh -F` does
  not show this. So the node checks owner and mode itself.
- It writes `IdentityAgent $CLAUDE_RC_SSH_AGENT`, never `${CLAUDE_RC_SSH_AGENT}`. With braces, `ssh` refuses the whole
  file when the variable has no value.
- The `exec` text has no quotes inside it.

The node writes the files after each `PUT /targets`, which the hub also sends when the node comes online. It works as
the account, sets mode 600 (700 for the folder) and never follows a link. The first line of `config.claude-rc` says that
changes are not kept.

The node adds the `Include` line when it is missing, and makes `~/.ssh/config` if there is none. It changes nothing
else in that file. If `~/.ssh/config` is a link, for example into a dotfiles folder, the node does not write to it. It
logs the line to add by hand.

**One account.** The node writes only for its own account. An instance that runs as another account, which a root node
allows today, keeps today's flow. After issue 229 there is no such instance.

**Two nodes on one account**, for example a checkout next to an installed node: the first line of the file also names the
state folder of the node that wrote it. A node that finds the name of another folder changes nothing and logs one line.

`install_ssh_config = false` in `[instance]` turns all of this off. The node then removes its own files. An `Include` of
a missing file does nothing, so the line can stay.

**Alternatives considered:** a wrapper command, `SSH_AUTH_SOCK` for the whole instance, and launchers for `ssh` in the
`PATH`. The idea doc compares them.

## Decision 2: one agent for each instance

Each instance with Allow SSH requests on gets one agent that runs as long as its control socket. There is no new
switch.

- **Linux:** the socket is `agent.sock` in the folder of the instance, next to `control.sock`, with the same owner and
  mode. The unit gets `CLAUDE_RC_SSH_AGENT=<path>`.
- **Windows:** the agent is a named pipe with a random name, new at each start of the instance. `WinSshNode` sets the
  variable next to `CLAUDE_RC_SSH_CONTROL`. The value has the form `\\.\pipe\<name>`: Git Bash changes a value that
  starts with slashes, and `ssh.exe` takes both forms from a variable.

The agent keeps the binding of each client connection. It answers:

| Request                            | Answer                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `session-bind`, not for forwarding | Check the signature of the host key over the session id. Keep the binding. Refuse a second one on the connection. |
| `session-bind`, for forwarding     | Failure. The connection gets no key and no signature from then on, also after another bind.                       |
| List keys                          | With a binding to a pinned host key: the public keys of the targets with that host key. Else an empty list.       |
| Sign                               | For a key from that list: Decision 3. Else failure.                                                               |
| Anything else                      | Failure                                                                                                           |

The agent is a new class, `InstanceAgent`. It shares `agentproto.ts`, `FrameReader`, `listenStaged` and the
`AgentTransport` seam with `GrantAgent`, which stays for today's flow.

**Units that exist.** Today the node writes the unit of an instance only at its creation and when a setting changes. So
at its start, a Linux node now looks at the units of the instances that have SSH requests on. It renders a unit again
when the line of the agent is missing or differs, and then runs one `daemon-reload`. It does not restart an instance.
The instance gets the variable at its next restart, and until then its sessions use today's flow.

## Decision 3: when the agent asks, and when a grant ends

The agent first runs the login data check of Decision 4 itself. So `ssh root@router`, which the hub would refuse, fails
without a prompt. Then it does the first of these that fits:

1. The instance has an active grant for the target: ask the hub to sign. A grant from `claude-rc ssh request` counts
   too, so a session can ask ahead of time with a reason and then run `ssh router`.
2. A request of this instance for the target waits: wait with it. One approval serves all logins that wait.
3. Else send `ssh.request` with `trigger: "connect"`, and wait.

The login fails when the hub refuses, the owner denies, or the request expires. The request lives for 10 minutes, also
when `ssh` gives up before. When a client closes its connection, the agent drops the sign request of that client and
keeps the access request. So a late approval signs nothing for a client that left.

If the hub answers a sign request with "the grant ended", the node drops the grant and starts again at step 2, once. This
covers a grant that ends while a login is on its way, and a `DELETE` that did not reach the node.

**After a lost connection.** Today a waiting request survives a restart of the node only on the hub, and an approval of
it then fails. So the hub ends the waiting connection requests of a node when the node comes online again, and the node
fails its waiting logins at a reset. The next `ssh` asks again.

**The end of a grant** works as today: after the minutes that the owner approved, 60 by default and 480 at most, or at a
revoke. An earlier draft also ended a grant 5 minutes after its last login. That closes access sooner, but it asks again
after each pause, and it is a second rule to explain. It can come later, like an approval "for this login only" for
sensitive targets.

## Decision 4: the hub checks the binding and the login data

The node is not the trust anchor, so the hub checks the binding again before it signs. For a sign that comes with a
binding, the hub checks:

- The binding's host key is the pinned host key of the grant's target.
- The host key's signature over the session id is valid. The supported host key types are `ssh-ed25519`,
  `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`, `ecdsa-sha2-nistp521` and `ssh-rsa` with `rsa-sha2-256` or
  `rsa-sha2-512` signatures. The hub builds the key as a JWK and verifies with `node:crypto`. ECDSA uses
  `dsaEncoding: "ieee-p1363"`, as `sudo/hub/ChangeTicketCheck.ts` does: strip the leading zero of each mpint and pad r
  and s to the curve size.
- The data to sign is an SSH login request (`SSH2_MSG_USERAUTH_REQUEST`, method `publickey` or
  `publickey-hostbound-v00@openssh.com`, with a signature).
- Its session id is the binding's session id.
- Its user is the target's account, and its key is the grant's key.
- For the host-bound method, its server host key is the pinned host key.

**The login data check applies to every grant**, also to explicit grants without a binding. Today the hub signs any data
for a grant's key. That lets a session use a grant to sign something that is not a login, for example with `ssh-keygen
-Y sign`. No flow of the launcher needs that. After this change the hub signs only an SSH login for the target's
account. Without a binding, the session id cannot be checked, which is the same as today.

The agent of an instance always sends the binding. The hub's grant record gets a `trigger` field, and the hub refuses a
sign without a binding on a grant that a connection started.

The hub checks the node of a grant and not the instance, as today.

## Decision 5: the wire changes

Hub to node:

- `PUT /targets`: each entry also has `port`, `publicKey` and `hostKey`. The body has `connectRequests: true`.
- `POST /grants`: an optional `trigger: "connect"`. The node then records the grant for the agent of the instance. It
  starts no other agent and writes no grant files. The answer has no `socket` and no `config`.

Node to hub, on the event stream. `HOST_EVENT_FIELDS` in `server/src/hosts/eventPayloads.ts` lists the fields that a hub
takes and drops all others, so it needs the new ones and a check for the nested `binding`:

- `ssh.request`: an optional `trigger: "connect"`. `minutes` and `reason` are then missing.
- `ssh.sign`: an optional `binding` with `hostKey`, `sessionId` and `signature`, each in base64.

`POST /sign-result`, from the hub to the node, gets `code: "grant-ended"` when the hub refuses because the grant is over.
The agent then asks again (Decision 3).

A new host key for a target now also ends the grants of the target and sends the targets to its nodes. Today it does
neither, and the nodes would keep the old key in their files.

The grant record on the node gets the instance id, so that the agent finds the grants of its instance.

An old hub does not send `connectRequests`. The node then writes no config blocks, and the agent lists no keys. So
nothing changes until the hub is updated. An old node ignores the new fields and keeps today's flow. No new routes.

## Decision 6: the approval screen and the push message

A connection request has no reason. The screen shows the instance, the target, the account and the address, as today,
and the line "Started by an SSH connection." The owner can change the minutes, as today.

The push message is `<instance> is connecting to <target>`. The Deny button and the close message work as today. The
phone app shows the same.

## Today's flow stays

`claude-rc ssh request` and `ssh -F` keep working as they are. They serve clients that this design does not cover, a
request with a reason, and instances that did not restart yet. To remove them later is a decision of its own, after the
new way has been in use for some releases.

## Smaller changes

- **The skill:** "Run `ssh <target>`. The first login waits while the owner approves. If it fails after about two
  minutes, run it once more. If the owner denied it, stop. Use `claude-rc ssh request` to give a reason first."
  `claude-rc ssh targets` lists the names, as today.
- **The audit log** has the trigger of each request.
- **The user guide**, `docs/configuration.md` and `docs/cli.md` describe the config files and the switch.

## Windows

A Windows node gets the same design. The files go into `%USERPROFILE%\.ssh` of the service user. These points differ:

- `ssh.exe` runs the `exec` text of `Match` with `cmd.exe`, also when `SHELL` names a bash, and `test` is not a command
  there. The block uses `if not defined CLAUDE_RC_SSH_AGENT exit 1`.
- `git` must use Windows OpenSSH (`core.sshCommand`). The `ssh` of Git for Windows cannot use pipes, as today.

### Hand test of 2026-12-28

On a Windows 11 node (10.0.26200) with OpenSSH_for_Windows 9.5p2, a stand-in agent on a named pipe and a stand-in server
on the same machine. All files were temporary and given with `-F`.

| Question                                           | Result                                                                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which `exec` text holds only with the variable     | `if defined`, `if not defined … exit 1`, `set <name>` and `cmd /d /c set <name>`, with `SHELL` unset or a bash. A full path of `cmd.exe` with slashes fails, and so does `test` |
| `IdentityAgent $VARIABLE`                          | Works with `//./pipe/<name>` and with `\\.\pipe\<name>` as the value                                                                                                            |
| `session-bind`                                     | Arrives before the keys are listed, with the pinned host key and a valid signature                                                                                              |
| A signature after 45 seconds                       | The login works                                                                                                                                                                 |
| `Include`                                          | A quoted path with a space works. A missing file is ignored                                                                                                                     |
| `GlobalKnownHostsFile`                             | `/dev/null` works. With `NUL`, the login fails                                                                                                                                  |
| Wrong host key                                     | Refused before the agent is asked                                                                                                                                               |
| Access lists, tried with `ssh-keygen` on key files | Accepted: inherited from the profile, and SYSTEM with the account, with or without Administrators. Refused: a file that Users can read                                          |
| `git` with `core.sshCommand`                       | Logs in through the agent                                                                                                                                                       |

So a Windows node can have the design.

A second test on the same day used a test build of the node, a real target and a phone. In a session, `ssh.exe` with the
name of the target asked for access and logged in after the approval. The same command ran again without a request. After
the owner revoked the access and denied the next request, the login failed at once with `Permission denied (publickey)`.

**`ssh` in Git Bash.** A session that runs commands in Git Bash gets the `ssh` of Git for Windows first. That program
cannot use pipes. Such a session must name `ssh.exe` with its path, as today. In PowerShell, `ssh` is the right program.

## Security

**One node account is one trust zone.** A session can use the socket of another instance of the same account, and so its
open grants. This is so today, and no SSH design changes it. Different accounts would. A grant works only for its
target and only until it ends, and the key cannot be copied. The approval screen shows the instance as a claim.

What gets stronger:

- The hub signs only a login for the account of the target. Today it signs any data with the key of a grant.
- With a binding, a signature works only for a session with the pinned host.

What gets weaker:

- A connection request has no reason, so the owner knows less when they approve.
- A session can cause prompts by accident, for example with a loop that runs `ssh` again after a deny.
- The node changes `~/.ssh/config` of the account by one line.

**A key of the session itself stays usable.** `IdentityFile` values add up over all blocks of an ssh config, and no
option resets the list. So when `~/.ssh/config` names a key for `Host *` or for the address of a target, and the target
accepts this key, `ssh` tries it after a deny and the login works. This is no way around the hub: the session has this
key and can use it with `ssh -F /dev/null` too. The guide says to remove such a key from the target.

## What was tested

On 2026-12-26, with OpenSSH 9.6p1 on Linux, a real `sshd` and a stand-in agent that held the key itself:

- The login waited 45 seconds for the agent and then succeeded.
- The binding came before the key list. Its signature was checked with `node:crypto` for host keys of the types
  `ssh-ed25519`, `ecdsa-sha2-nistp256` and `ssh-rsa`. A changed session id failed the check.
- The login data had the session id of the binding, the account, the key and the host key.
- For a server with another host key, the agent listed no key and the login failed.
- `git`, `rsync` and `scp` worked through the config.
- The blocks matched by name and by account and address, and only with the variable set.

Not tested: Ansible, Dropbear as a target, and the hub in the flow.

## Tests

- The config file: the text for a target; the two cases without an address block; a failed `ssh -G` keeps the old file;
  the `Include` line is added once and at the top; a link is not followed; the switch removes the files.
- `agentproto`: parse `session-bind` and the login data of both methods, with recorded vectors.
- The binding check: each host key type; a wrong signature; a second bind; a bind for forwarding and then a normal one.
- `InstanceAgent`: the key list with each kind of binding; a sign with a grant, with a waiting request and with none; a
  deny; an expiry; the client leaves while it waits; two instances do not share grants.
- Failures: a sign after the end of the grant asks again once; a restart of the node with a waiting request; a client that
  leaves before the approval; a new host key for a target.
- The start of a node: units that differ are replaced, and no instance restarts.
- The hub: the approved minutes; the login data check on every grant; no unbound sign on a grant from a connection.
- Old hub with new node, and new hub with old node.
- Linux CI, with a real `ssh` and `sshd`: a login waits, the test approves, the login works. A server with another host
  key gets no signature.

## Rollout

No state migration and no manual step. The node writes the units again at its start (Decision 2), and writes the config
files when the hub sends the targets. Update the hub and the nodes in any order. Restart an instance to use the new way
in it.
