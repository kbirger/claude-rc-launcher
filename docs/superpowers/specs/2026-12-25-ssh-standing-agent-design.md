# SSH access that asks on the first connection

Status: draft for the owner's review. Tracks [issue 220](https://github.com/kbirger/claude-rc-launcher/issues/220).
The owner is weighing an alternative to the standing agent (Decision 1):
[one SSH agent for one command](../ideas/2026-12-26-ssh-run-wrapper.md). Do not build this spec before that is decided.
Read with the [SSH delegation design](2026-11-23-ssh-delegation-design.md) and [the user guide](../../ssh-delegation.md).

## Intent

Today a session reaches a target in two steps. It runs `claude-rc ssh request <target>` and waits for the owner. Then it
runs the printed `ssh -F <config> <target>`. The node opens a keyless SSH agent for the grant, and the hub signs each
request while the grant lives.

The two steps are the weak part. A session must know about them, so it needs the `ssh-access` skill. Tools that run
`ssh` themselves, such as `git`, `scp`, `rsync` and Ansible, do not use `-F`, so they need extra flags or a wrapper.

This design keeps the hub as the only signer and keeps one approval for each grant. What changes is how a grant starts.
Each instance gets one agent that runs all the time. Its socket is the instance's `SSH_AUTH_SOCK`. When `ssh` connects to
a known target, the first signature opens the same request that `claude-rc ssh request` opens today. The owner approves
it on the phone. Then the signature goes out, and later connections use the grant until it ends.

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

- `ssh <target>`, `git`, `scp`, `rsync` and Ansible reach a target with no `claude-rc` step and no `-F`.
- Every grant still needs the owner's approval with an unlock, as today. Nothing renews a grant silently.
- The private key stays on the hub. The node and the session never hold it.
- The hub signs only a login to the pinned host, for the target's account, on a session that the binding names.
- `claude-rc ssh request` keeps working unchanged, for clients without the binding and for approval ahead of time.
- An agent that the instance already uses (`instance.ssh_auth_sock`) keeps working for every other host.

## Anti-goals

If any of these happens, the design failed:

- A signature from the hub without an approved, active grant.
- A connection to an unknown host, or to a host whose key is not the pinned one, that gets a signature from the hub.
- A stream of approval prompts that a session can cause without limit.
- A change that breaks the explicit flow (`claude-rc ssh request`, then `ssh -F`).

## Non-goals

- Ending open SSH connections when a grant ends. As today, only new signatures stop.
- SSH clients without the binding: OpenSSH older than 8.9, Dropbear's `dbclient`, paramiko and Go's `x/crypto/ssh`. They
  keep using `claude-rc ssh request`.
- Maintenance grants and test grants. They keep their own grant agent and config. Issue 229 moves the maintenance run
  to a node route (`/api/ssh/grants/:id/run`). This design does not touch that route or those grants.
- Certificate mode (phase 5 of the approver roadmap). The standing agent can hold a certificate later. This design does
  not need one.

## The flow

```mermaid
sequenceDiagram
  autonumber
  participant S as ssh in the session
  participant A as Standing agent (node)
  participant H as Hub
  participant P as Owner's phone
  participant T as Target
  S->>T: Key exchange
  S->>A: session-bind: host key, session id, signature
  A->>A: Check the signature. Find the targets with this pinned host key on this node.
  S->>A: List keys
  A-->>S: The public keys of those targets only
  S->>T: "Would you take this key?" (no signature yet)
  T-->>S: Yes
  S->>A: Sign the login data
  alt An active grant for this instance and target
    A->>H: ssh.sign with the binding
  else No grant yet
    A->>H: ssh.request with trigger "connect"
    H-->>P: Push: "<instance> is connecting to <target>"
    P->>H: Approve and unlock
    H->>A: POST /grants, as today
    A->>H: ssh.sign with the binding
  end
  H->>H: Check the grant, the binding and the login data
  H-->>A: Signature
  A-->>S: Signature
  S->>T: Login
```

The `ssh` client keeps the connection to the target open while it waits for the agent. So the first connection waits
for the owner. The limit is the login grace time of the server: 120 seconds by default for OpenSSH (`LoginGraceTime`).
If the owner is slower, the first connection fails. The request still waits for 10 minutes as today, and the grant is
made when the owner approves. The next connection then works at once. The skill says this.

## Decision 1: one standing agent per instance, next to today's grant agents

Each instance with Allow SSH requests on gets one agent: a Unix socket on Linux, a named pipe on Windows. On Linux in
system scope the socket is `/run/claude-rc-ssh/agents/<random hex>.sock` (see the hardening below). In user scope it is
`<instance dir>/agent.sock`, where the instance folder is the one that holds the control socket today,
`$XDG_RUNTIME_DIR/claude-rc-ssh/<instance>/` (PR 231). The node opens the socket with the control socket and closes it
with it.

The unit gets `SSH_AUTH_SOCK=<agent socket>`. A unit is written before the node knows whether the hub understands
connection requests (Decision 5). So the socket always exists while SSH requests are on. Without a new hub it only
passes requests to the upstream agent (Decision 2), and it never opens a connection request. A unit change reaches a
running instance only at its next restart. The node does not restart instances for this.

**Which instance is calling.** The agent uses only the grants of its own instance, so it must know which instance
connected. The protection is the same as for today's control channel on each platform:

- **Linux:** only the instance user and root can open the socket. Two instances that run as the same user can open
  each other's socket, as they can open each other's control socket today.

  **Hardening: names that cannot be listed.** In system scope, the socket does not go into the instance folder, which
  its user can list. It goes into `/run/claude-rc-ssh/agents/`, which belongs to root with mode 711. The socket name is
  128 random bits in hex, made new at each instance start. The socket belongs to the instance user with mode 600. A
  process that knows the name can open it, and nobody but root can list the folder. So a session cannot find a
  sibling's socket by guessing or by listing.

  This only raises the bar. A session that runs as the same user can still find the name on purpose:
  `/proc/net/unix` lists the path of every listening Unix socket to every user, and `/proc/<pid>/environ` of a
  sibling holds its `SSH_AUTH_SOCK`. A private mount namespace would not help either: the same user reaches it through
  `/proc/<pid>/root/`. In user scope, the node and the sessions share one account, so the account could change the mode
  of its own folder. There the socket stays in the instance folder. Real isolation between instances needs separate
  Unix users (the run-as policy of issue 229).
- **Windows:** every instance runs as the service user, and every pipe has the same access list (SYSTEM and the
  service user). The control pipe tells instances apart by a token in `CLAUDE_RC_SSH_TOKEN`. An SSH client cannot send
  a token to an agent, so the pipe name does that job instead: each instance gets its own pipe,
  `\\.\pipe\claude-rc-agent-<32 random hex>`, made new at each instance start and given only in that instance's
  `SSH_AUTH_SOCK`. The docs already say that the token "stops mistakes" and "does not stop a hostile session of that
  user", because such a session can read the environment of a sibling. The random pipe name gives the same level.
  It has one more weakness: pipe names can be listed. A hostile session could already get past the token, so this
  changes nothing in practice. The approval screen keeps showing the instance as a claim.

On Windows the node sets `SSH_AUTH_SOCK` in the instance's environment, next to `CLAUDE_RC_SSH_CONTROL`
(`WinSshNode`). A Windows node has no upstream agent (`instance.ssh_auth_sock` is refused there). The node writes the
ssh config files of Decision 6 into `%USERPROFILE%\.ssh\` of the service user. The `ssh` program must be Windows
OpenSSH 9.0 or newer, as for SSH requests today. The Git for Windows `ssh` cannot use pipes, as today, so `git` there
needs `core.sshCommand` set to Windows OpenSSH. The 9.0 minimum that SSH requests already need covers the binding
(Smaller changes).

**Grants know their instance on the node.** The node's grant record gets `instanceId`, so that the agent can find the
active grant of its own instance for a target. A connection grant does not start a per-grant socket and writes no grant
files: `POST /grants` for a grant that a connection started only records the grant in the agent. The hub tells the node
which kind it is with `trigger: "connect"` in the body.

Today's per-grant agent stays for the explicit flow, the test grant and maintenance grants. The standing agent is a new
class, `InstanceAgent`. It shares the protocol code (`agentproto.ts`, `FrameReader`) and the transport seam
(`AgentTransport`) with `GrantAgent`. A later change can make the explicit flow use the standing socket too. This design
leaves it alone, so that nothing that works today changes.

**Alternative considered:** replace the per-grant agent with the standing agent everywhere. That is fewer sockets, but
it changes the explicit flow, the test grant and the maintenance files that issue 229 builds on. Rejected for this step.

## Decision 2: what the agent answers

The agent keeps state for each client connection: the binding, if one came.

| Request | Answer |
|---|---|
| `session-bind@openssh.com`, `is_forwarding` false | Check the host key signature over the session id. Refuse a second bind on the same connection, and a session id that this agent saw before. Keep the binding. Also pass the message to the upstream agent, if there is one. |
| `session-bind@openssh.com`, `is_forwarding` true | Failure, and the connection is marked as forwarded. A forwarded connection never gets a target key listed or signed, also after a later bind. `ssh` sends such a bind on each forwarded agent channel, so a far host's `ssh` could otherwise bind to a target on it. Today's `ssh-agent` follows the same rule. |
| List keys, with a binding that names a pinned host key of a target on this node | The public keys of those targets. Several targets can share one host, one for each account. Nothing from the upstream agent. |
| List keys, with any other binding, or with no binding | The upstream agent's list, or an empty list. |
| Sign, for the key of a target, with a matching binding | The sign flow below. |
| Sign, for the key of a target, without a binding | The sign flow only when an explicit grant is active for this instance and target. Else failure. This is what today's grant agent allows. |
| Sign, for any other key | Pass to the upstream agent, or failure. |
| Every other request (add key, remove key, lock and others) | Pass to the upstream agent, or failure. |

The node needs three more fields for each target to do this: its port, its public key and its pinned host key.
`PUT /targets` carries them (Decision 5).

The agent remembers the session ids that it bound, in memory, the last 1024 of them. A restart forgets them. That is
safe: the hub checks the session id inside the login data (Decision 4), and a server accepts a signature only for its
own session.

**The upstream agent** is the socket in `instance.ssh_auth_sock`, when it is set. It is one setting for the whole node.
Today that value becomes the `SSH_AUTH_SOCK` of every unit. With this design the standing agent takes
`SSH_AUTH_SOCK`, and it passes to the upstream agent everything that is not for a target. So the owner's own keys keep
working for other hosts.

The node runs as root, so a careless pass-through would let an instance user use an upstream agent that it could not
open before. So the agent passes through only when the instance user could open the upstream socket itself: the agent
checks the owner and mode of the socket and its folder for the instance user's uid and groups. Else it acts as if there
were no upstream. Each client connection gets its own upstream connection, so that the upstream's own bind state stays
per connection.

## Decision 3: the sign flow, and the limits on prompts

When a sign request is for a target's key:

1. If the instance has an active grant for the target, the agent sends `ssh.sign` with the binding, as in Decision 5.
   An explicit grant of the same instance counts too. If there are two, the one that ends last is used.
2. Else, if a request for this instance and target is already waiting, explicit or not, the sign joins it. One
   approval serves every connection that waits.
3. Else, if the owner denied a request for this instance and target in the last 10 minutes, the agent answers failure at
   once. No new prompt.
4. Else the agent sends `ssh.request` with `trigger: "connect"`, no minutes and no reason. The request lives in the
   broker for its usual 10 minutes, whether or not the client stays. The client's sign waits for the grant while its
   connection is open. Then it continues at step 1.

The agent answers failure when the hub refuses, the request expires, or the grant ends while it waits. Signs on an
active grant keep today's 10-second limit.

**The hub enforces the limits too**, because the node is not the trust anchor:

- A connection request for a node, instance and target that already has a waiting request joins that request. So does
  an explicit request. The owner sees one row.
- After a deny, the hub refuses connection requests for that node, instance and target for 10 minutes. An explicit
  `claude-rc ssh request` still works: it is a deliberate act, and it carries a reason.
- The hub refuses a connection request when that instance already opened 3 of them in the last 10 minutes.

The node needs to know a deny from an expiry for step 3. The reject call (`POST /requests/:id/reject`) gets a `code`:
`denied`, `expired` or `refused`, next to today's text.

The numbers (10 minutes, 3 requests) are fixed in the code, like the other grant limits.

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
for a grant's key. That lets a session use a grant to sign something that is not a login, for example with
`ssh-keygen -Y sign`. After this change the hub signs only an SSH login for the target's account. Without a binding, the
session id cannot be checked, which is the same as today.

A connection request needs a binding, so a request with `trigger: "connect"` always leads to bound signs. The hub's
grant record gets a `trigger` field, and the hub refuses an unbound sign on a grant that a connection started.

The hub still checks the node of a grant and not the instance. Instance scoping stays on the node, as today.

## Decision 5: the wire changes

Hub to node:

- `PUT /targets`: each entry also has `port`, `publicKey` (the `ssh-ed25519 <base64>` key of the target) and `hostKey`
  (the pinned line, `<type> <base64>`). An old node ignores the extra fields.
- `POST /grants`: an optional `trigger: "connect"`. The node then records the grant for the standing agent only.
- `POST /requests/:id/reject`: an optional `code` (Decision 3).

Node to hub, on the event stream:

- `ssh.request` gets an optional `trigger`: `"command"` (default, today) or `"connect"`. With `"connect"`, `minutes` and
  `reason` are not sent. The hub uses the default length of 60 minutes, as for a request without minutes today.
- `ssh.sign` gets an optional `binding`: `{ hostKey, sessionId, signature }`, each base64.

No new hub route and no new node route. In particular, nothing uses `/api/ssh/grants/:id/run`, which issue 229 takes
for maintenance runs. For a connection grant, the answer of `POST /grants` has no `socket` and no `config`.

An old hub ignores `trigger` and `binding`. So a new node with an old hub would show a connection request as a normal
request, and the hub would sign without the checks. To avoid that, the node turns the standing agent on only when the
hub says it understands connection requests: the hub adds `connectRequests: true` to `PUT /targets`. Until then the
socket only passes requests to the upstream agent (Decision 1).

## Decision 6: an ssh config for the targets

The `ssh` client checks the host key before it talks to the agent. A session runs without a terminal, so `ssh` cannot ask
about an unknown host key. It fails with `Host key verification failed` before the agent sees anything. Also, today the
session needs the address and the account of a target, which `ssh -F` gives.

So the node writes these files into the home of each instance user, as it writes the skill:

- `~/.ssh/claude-rc/known_hosts`: one line for each target that this node can reach, from the pinned host keys.
- `~/.ssh/claude-rc/<target id>.pub`: the public key of each target. With `IdentitiesOnly yes`, `ssh` offers an agent
  key only when an `IdentityFile` names it. Today's `grantConfig` writes the grant's `.pub` file for the same reason.
- `~/.ssh/config.claude-rc`: one `Host <target id>` block for each target. It has the same options as today's
  `grantConfig`, with three changes:
  - `IdentityAgent SSH_AUTH_SOCK`. This literal value tells `ssh` to use the variable, which is the agent of the
    instance that runs it, even when several instances share one user. It also wins over a later `Host *` block that
    names another agent.
  - `IdentityFile ~/.ssh/claude-rc/<target id>.pub` and `UserKnownHostsFile ~/.ssh/claude-rc/known_hosts`.
  - `HostKeyAlgorithms <the pinned type>`. Without it, `ssh` could negotiate another host key type, and the binding
    would not match the pin.

  The options that stay: `HostName`, `Port`, `User`, `IdentitiesOnly yes`, `PasswordAuthentication no`,
  `KbdInteractiveAuthentication no`, `GlobalKnownHostsFile /dev/null`, `StrictHostKeyChecking yes`,
  `ControlMaster no` and `ControlPath none`. The last two matter: a user's `ControlPersist` would keep access alive
  after the grant ends.

To make `ssh` read the second file, the node puts one line at the top of `~/.ssh/config`:
`Include ~/.ssh/config.claude-rc`. It has to be at the top: for most options `ssh` uses the first value that it finds.

`ssh` reads an included file in the top-level context and restores the `Match` state after it, so existing `Host` and
`Match` blocks keep working. Two side effects:

- A `Host` alias of the user with the same name as a target id loses to the target block. The node logs one line
  when it finds such an alias.
- On a single-user node (PR 231), the instance user is often the owner's own account, so the owner's own shell reads
  the target blocks too. There `SSH_AUTH_SOCK` is the owner's normal agent, which has no target key. So
  `ssh <target>` from the owner's shell fails, as it does today. Other hosts are not affected.

The config files have the managed line with the hash, as the skill file has. The node never changes a file that a person
edited, and it never adds the `Include` line twice. It works as the instance user, never follows a link, and keeps file
modes at 600. `install_ssh_config = false` in `[instance]` turns this off, like `install_skill`.

Then `ssh router`, `git clone router:/srv/repo` and `rsync -a router:/etc/ ./` work. `ssh admin@192.168.1.1` works too,
when the session already trusts that host key. The agent checks the host key against the pin either way. The known_hosts
file is only for the client's own check.

**Alternative considered:** no change to `~/.ssh`. Sessions then use `ssh -F <file>`, which a new command prints. That
keeps the home untouched, but `git` and the other tools still need extra flags, which is the problem this design
solves. The opt-out covers people who want this.

**Open question for the owner:** is a managed `Include` line in `~/.ssh/config` acceptable? It is the one change in
this design that edits a file the user owns.

## Decision 7: the approval screen and the push message

A connection request has no reason and no minutes, so the screen shows:

- `<instance> is connecting to <target> (<account>@<address>)`.
- "Started by an SSH connection. The session gave no reason." The owner can still set the minutes. The default is 60.
**Alternative considered:** show the command line of the process that connected to the agent. Bun sockets expose no
`SO_PEERCRED`, the only other way is a racy search of `/proc`, and the answer would mostly be `ssh <target>`, which
says nothing new. Left out.

The push message reads `<instance> is connecting to <target>`. The Deny button and the close message work as today. The
phone app shows the same fields, from the same grant record.

## Smaller changes

- **The skill** gets shorter: "Run `ssh <target>`. The first connection waits up to 2 minutes while the owner approves.
  If it fails before then, wait and run it again. If the owner denied it, stop. Use `claude-rc ssh request` when the
  `ssh` client is old or when you want to give a reason and a length first."
- `claude-rc ssh targets` also prints whether the standing agent is on.
- **The audit log** records the trigger of each request, and the binding's host key fingerprint for each sign.
- **The client check (Windows):** a Windows node already refuses SSH requests with a Windows OpenSSH older than 9.0
  (`platform/windows/sshclient.ts`). Windows OpenSSH is built from OpenSSH portable, which sends the binding from 8.9
  on, so no new check is needed. The hand test on a Windows node must confirm that the binding arrives. A Linux node needs no check: an old client simply gets no target key listed,
  and falls back to the explicit flow.

## Security

What stays the same:

- The key never leaves the hub, and the hub signs only during an approved grant.
- Root on a node can use the socket of any instance. Today that is true during a grant. Now root can also open a
  connection request at any time. It still needs the owner's approval, and the hub limits the prompts (Decision 3).
- An instance user reaches the upstream agent only when it could open that socket itself (Decision 2).

What gets stronger:

- The hub signs only an SSH login, for the target's account. Today it signs any data with the grant's key.
- With a binding, a signature works only on a session with the pinned host. Today the node's `StrictHostKeyChecking`
  is the only host check, and a session can override its config.

What gets weaker:

- The socket exists all the time, not only during a grant. Anything that runs as the instance user can ask for access
  at any time. Today it also can, through the control socket.
- A connection request has less context than an explicit request: no reason. The owner may approve something that
  the session did not need. The deny cooldown and the request limit on the hub keep a denied session from asking again
  and again.
- The `Include` line and the two files change the home of the instance user. They are managed with a hash and can be
  turned off.

## Tests

- Linux system scope: the agents folder is root 711; each socket name is random and new at each start; the socket belongs to the instance user with mode 600.
- Windows: each instance gets its own pipe name, new at each start; `SSH_AUTH_SOCK` holds it; a client on another
  instance's pipe uses only that instance's grants.
- `agentproto`: parse `session-bind@openssh.com` and the login request data (both methods). Vectors from a real
  OpenSSH session, recorded with a test server.
- Binding check: valid and invalid signatures for each host key type; a reused session id; a second bind; a forwarding
  bind, then a normal bind on the same connection.
- `InstanceAgent`: list keys with a matching binding, another binding and no binding; pass to an upstream agent, and
  refuse to when the instance user could not open it; sign with a connection grant, with an explicit grant of the same
  instance, with a waiting request, after a deny; the client closes while it waits.
- Hub: the login data check refuses non-login data on every grant; a connection grant refuses unbound signs; a
  connection request joins a waiting request; the deny cooldown and the request cap; an old node without `binding`
  still works for explicit grants.
- Node: `POST /grants` with `trigger: "connect"` starts no per-grant socket and writes no grant files.
- Node files: the `Include` line is added once at the top, never to an edited file; the opt-out; no links followed.
- An end-to-end test with a real `ssh` client and a test `sshd` in the Linux CI job: `ssh <target>` waits, the test
  approves, the login works; a host with another host key gets no signature.

## Rollout

The hub and the node both need the new version. A new node with an old hub keeps the standing agent off (Decision 5).
A new hub with an old node works as today. No state migration. No `MANUAL-UPDATE` footer: the update writes the units
again and the node writes the new files at its next start. A running instance gets the new `SSH_AUTH_SOCK` at its next
restart. Until then it keeps the explicit flow.

## Questions for the owner

1. Is a managed `Include` line at the top of `~/.ssh/config` acceptable (Decision 6)? Recommended: yes, with the
   `install_ssh_config` opt-out.
2. Should the standing agent come with Allow SSH requests, or should it have its own instance switch? Recommended:
   comes with Allow SSH requests, so an instance has one switch for SSH.
3. Are the limits right: a 10-minute cooldown after a deny, and 3 connection requests in 10 minutes for each instance?
   Recommended: yes.
4. Should the login data check (Decision 4) also apply to explicit grants? Recommended: yes. It may break a session that
   uses a grant for something other than login, and nothing in the docs supports that use.
