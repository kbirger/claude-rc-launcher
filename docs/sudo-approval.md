# Sudo approval

Sudo approval lets a Claude Code session run one command with full rights on its node, with your approval. On a Linux node the command runs as root. On a Windows node it runs as `SYSTEM`. You approve each command on your phone, with a passkey, after you read the exact command.

Without it, a session has no rights of its own. With it, the session still has no rights. It can only ask, and each approval runs one command once.

This page explains the setup, the use and the design. The details of each step are on other pages, and this page links to them.

## How it works

These terms are used on this page:

- The hub is the machine that runs the web UI.
- A node is a machine that runs sessions. The hub itself is the node `local`.
- An instance is one `claude remote-control` server. Its sessions run on one node.
- The helper is `claude-rc-elevate`, a small Go program on the node. It builds a request, checks a ticket and runs the command.
- A request is the exact command, in a fixed text form, with the node, the user, the folder and an end time.
- A ticket is the answer of authentik: an ID token that authentik signs and that holds the request.

The flow has six steps:

1. A session runs `claude-rc sudo -- <command>`. The helper turns the command into a request.
2. The node sends the request to the hub. The hub sends you a push message, and the request shows on the Access requests page.
3. You open the link. Authentik shows the command, and asks for your passkey.
4. Authentik signs a ticket that holds the request. The hub carries the ticket back to the session.
5. The helper checks the ticket against the public key of authentik that is pinned on the node. It also checks that the ticket was not used before.
6. The helper runs the command. On Linux, sudo starts the helper as root. On Windows, the elevate service, which runs as `SYSTEM`, starts the command.

The hub never signs anything in this flow. It cannot make, change or reuse a ticket. Read [Sudo approval](security.md#sudo-approval) for the guarantee and the limits.

## Set up

Do these setups in order. You need the `admin` role for the authentik setup and for the approvals. You need the `write` role for the instance setting.

### Authentik

The hub needs a sudo application in authentik. The authentik setup script makes it with `--sudo`. It prints three values that each node needs: the sudo issuer, the client id and the key fingerprint. Read [Sudo approval in the authentik setup](authentication.md#sudo-approval).

The script makes the sudo objects through the authentik API. After that, each update of the launcher on the authentik host writes the authentik blueprint of the new release. A blueprint is a file that authentik reads to make or change its objects. Read [The authentik blueprint](#the-authentik-blueprint).

### A Linux node

Run `claude-rc-launcher elevate install` as root, with the three values from the authentik setup. It writes the helper, its configuration file, the folder of used tickets and one sudoers line for each session user.

```sh
sudo claude-rc-launcher elevate install \
  --issuer https://auth.example.com/application/o/claude-rc-sudo/ \
  --client-id <client id> \
  --user alice --approver <authentik username> \
  --key-fingerprint <sha256>
```

Read [The sudo node files](install.md#the-sudo-node-files) for every flag and check. `deploy/install-binary.sh --sudo` and `claude-rc node setup --sudo` run the same step. Read [Authentik and sudo flags of the install script](install.md#authentik-and-sudo-flags-of-the-install-script) and [Sudo approval on a new node](cli.md#sudo-approval-on-a-new-node).

### A Windows node

Run `install.ps1 -Sudo` in an elevated PowerShell, with the same three values. It writes the helper, its configuration file and the folder of used tickets. It also installs the service `claude-rc-elevate`, which runs as `LocalSystem`.

```powershell
.\install.ps1 -Sudo -SudoIssuer https://auth.example.com/application/o/claude-rc-sudo/ -SudoClientId <client id> -SudoApprover alex -SudoKeyFingerprint <hex>
```

Read [Sudo approval on Windows](install.md#sudo-approval-on-windows) for every parameter and the access lists.

### The instance

No instance can ask by default. Open the More menu of the instance card, choose the entry that opens the instance options, and turn on Allow sudo requests. A change restarts a running instance. Only the web UI sets this option.

On a Windows node, the node refuses to turn the option on until the `claude-rc-elevate` service runs. A Linux node does not check the helper when you turn the option on. The command in the session reports a missing helper.

The node then installs the skill `sudo-access` for the sessions of the instance. The skill tells a session when and how to use `claude-rc sudo`, and lists every message. On Linux, it goes into the home of each user whose instance has the option on. On Windows, it goes into the home of the service user.

## Use it

### In a session

Put `--` before the command. Everything after it is the command and its arguments.

```sh
claude-rc sudo --reason "restart the web server" -- systemctl restart nginx
claude-rc sudo --runas postgres -- psql -c "select 1"
claude-rc sudo --reason "rotate the logs" --script ./rotate.sh
```

```powershell
claude-rc sudo --reason "restart the print queue" -- powershell -NoProfile -Command "Restart-Service Spooler"
```

The command prints `waiting for approval: <link>` on stderr and waits. After the approval, the command runs, and its output goes to the output of `claude-rc sudo`. The exit code of `claude-rc sudo` is the exit code of the command. A refusal exits with code 1. A wrong call exits with code 2.

These points differ on Windows:

- `--runas` and `--script` are not supported. They exit with code 2.
- The command runs in the `System32` folder.
- The output of `claude-rc sudo` must go to a file or a pipe, not to a console.

On both systems, the command gets no input: stdin is closed. Read [Run one command as root](cli.md#run-one-command-as-root) for every flag, the size limit and every message.

### Approve or deny

1. The hub sends a push message: `Sudo approval requested`, with the node, the instance and the reason. The message never holds the command.
2. Tap the message, or open Access requests in the menu and tap Open on the request.
3. Authentik shows the request: the node, the user, the folder and the command. Read the command.
4. Send the page, and use your passkey.
5. Authentik sends you back to Access requests, which shows the result at the top.

To refuse, tap Deny on the Access requests page or in the notification. A request that nobody answers ends after 5 minutes.

Read [Access requests](web-ui.md#access-requests) for the page.

## Architecture

This section shows the parts of sudo approval and how one approval moves between them. The diagrams use Mermaid. GitHub renders them.

### Parts

The session and the node use the same control channel as [SSH delegation](ssh-delegation.md#architecture). The hub carries the request to authentik and the ticket back. The trust is between authentik and the helper: the helper trusts only the key of authentik that is pinned in its configuration file.

```mermaid
flowchart TB
  subgraph Node["Node"]
    S["Session: claude-rc sudo"]
    C["Control channel of the instance"]
    N["Node service"]
    E["Helper claude-rc-elevate"]
    F[("elevate.json: pinned key, approvers, users")]
  end
  subgraph Hub["Hub"]
    H["Sudo service"]
  end
  P["Owner: phone or browser"]
  A["authentik: sudo application, passkey"]

  S -- "request, then wait" --> C --> N
  N -- "sudo.request event on GET /api/events" --> H
  H -- "POST /api/sudo/requests/:id/link, ticket or reject" --> N
  H -- "push message" --> P
  P -- "approve with passkey" --> A
  A -- "ticket: ID token signed by authentik" --> H
  S -- "ticket" --> E
  F -. "checks against" .-> E
```

### One approval on Linux

```mermaid
sequenceDiagram
  autonumber
  participant S as Session
  participant E as Helper
  participant N as Node
  participant H as Hub
  participant P as Owner
  participant A as authentik
  S->>E: claude-rc-elevate request -- command, with no rights
  E-->>S: Request: node, user, run-as user, folder, command, random number, end time
  S->>S: sudo -n -l: can this user run the helper?
  S->>N: The request, on the control socket of the instance
  N->>N: Check that the instance has Allow sudo requests on
  N->>H: sudo.request event
  H->>H: Check the end time, make a PKCE verifier
  H->>N: POST /api/sudo/requests/:id/link
  N-->>S: The link. The command prints waiting for approval
  H-->>P: Push message: node, instance, reason
  P->>H: GET /sudo/open/:id, as an admin
  H-->>P: Redirect to authentik, with the request as the nonce
  P->>A: Open the sudo flow
  A->>A: Show the command, check the request, ask for the passkey
  A-->>P: Redirect to /sudo/callback with a code
  P->>H: GET /sudo/callback
  H->>A: Exchange the code, with the PKCE verifier
  A-->>H: ID token, signed by authentik, nonce = the request
  H->>N: POST /api/sudo/requests/:id/ticket
  N-->>S: The ticket
  S->>S: Check that the nonce of the ticket is the own request
  S->>E: sudo -n claude-rc-elevate run <ticket>, now as root
  E->>E: Check the ticket, the paths and the used tickets, write the syslog line
  E->>E: Switch to the run-as user, then run the command
```

These points belong to the diagram:

- Steps 1 and 2 run the helper with no rights. The helper finds the program through the fixed `PATH` of its configuration file. The folder of the request is `/`.
- In step 3, the command stops before you see anything if the sudoers file has no line for this user.
- In step 11, the hub checks your login and the `admin` role. In step 16, the hub accepts each callback once.
- The hub reads only the end time of the request. It does not read or check the command.
- In step 22, sudo starts the helper as root. Only the `run` mode of the helper is in the sudoers line.
- The node waits 11 minutes at most. If the hub stream closes, the request fails with `the hub connection was lost`.

### One approval on Windows

The steps between the request and the ticket are the same as on Linux. The diagram shows them as one step. The node uses a named pipe and a token instead of a socket. The command runs in the elevate service, not through sudo.

```mermaid
sequenceDiagram
  autonumber
  participant S as Session
  participant E as Helper
  participant N as Node
  participant H as Hub and authentik
  participant W as Elevate service, SYSTEM
  S->>S: Check that the service claude-rc-elevate runs
  S->>E: claude-rc-elevate.exe request -- command, with no rights
  E-->>S: Request version 2: program path, command line, folder System32
  S->>N: The request and the token, on the control pipe
  N->>H: sudo.request event
  H-->>N: The ticket, after the approval
  N-->>S: The ticket
  S->>W: Ticket and output handles, on the pipe claude-rc-elevate
  W->>W: Find the Windows account of the caller from the pipe
  W->>W: Check the ticket, the program, the folder and the used tickets
  W->>W: Write the audit record in the Application log
  W->>W: Start the command in a job, as SYSTEM
  W-->>S: Exit code, when the command ends
```

These points belong to the diagram:

- The helper takes only an `.exe` program. It refuses `.bat` and `.cmd` files. Name the program, for example `cmd.exe /c` or `powershell -NoProfile -Command`.
- The request holds the full path of the program and the command line as Windows reads it. The approval page shows both.
- The service finds the caller from the pipe, not from the request. The account must be the session account of `elevate.json`.
- The program must belong to `SYSTEM`, Administrators or TrustedInstaller, and no other account can write it.
- The command runs in a job object. If `claude-rc sudo` ends early, the service stops the command.

### The request and the ticket

The helper writes the request as JSON in a fixed order, with no spaces, and then encodes it as base64url. The request is the `nonce` of the authorization request, so authentik puts it into the ticket as it is.

| Field | Version 1 (Linux) | Version 2 (Windows) |
|---|---|---|
| `v` | `1` | `2` |
| `node` | The node name of `elevate.json` | The same |
| `user` | The session user | The session account, as `DOMAIN\name` |
| `runas` | `root` or a user of the run-as list | Always `SYSTEM` |
| `cwd` | `/` | The `System32` folder |
| Command | `argv`: the program path and the arguments | `prog`: the program path, and `cmdline`: the command line |
| `rand` | 16 random bytes | The same |
| `exp` | The end time, 5 minutes after the request | The same |

The request can be at most 5632 bytes, because it travels in the address of the authentik page.

The helper accepts a ticket only if all of these are true:

- The signature is ES256 and matches the pinned public key and its key id.
- The issuer and the client id are the values of `elevate.json`.
- The user who approved (`sub`) is in the list of approvers.
- The request in the ticket has the right version, and names this node, the calling user and an allowed run-as user.
- The request and the ticket have not expired. The helper allows 30 seconds of clock skew.
- The random number of the request was not used before. The helper keeps the used numbers until they expire.

The helper writes its audit line before it runs the command. On Linux the line goes to syslog. On Windows it goes to the Application log, source `claude-rc-elevate`. If it cannot write the line, it does not run the command.

### The authentik blueprint

The authentik page that shows the command is part of the sudo flow. Its fields and its check run as small Python expressions in authentik. These expressions must read the request versions that the nodes send. Version 2 came with Windows sudo.

```mermaid
flowchart LR
  R["Release: claude-rc-sudo-blueprint.yaml"] -- "update of the launcher on the authentik host" --> U["Update agent, as root"]
  U -- "check against SHA256SUMS, write sudo.yaml" --> B[("Blueprint folder of authentik")]
  B -- "authentik applies the blueprint" --> A["Sudo flow: show, check, validate"]
  U -. "read back with a view-only token" .-> A
```

The update agent writes the blueprint only on the host that has the `[authentik_blueprint]` table in its configuration file. It keeps the old file as `/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev`. It reads the flow back for up to 90 seconds to make sure that authentik applied it. It reports a hand edit in authentik, but it does not repair it. Read [Keep the sudo objects in step with the release](authentication.md#keep-the-sudo-objects-in-step-with-the-release).

If the blueprint is older than a node, authentik refuses the request of that node with `INVALID REQUEST`. Update the authentik host first.

### Linux node and Windows node

| Part | Linux node | Windows node |
|---|---|---|
| Runs the command as | root, or a user of the run-as list | `SYSTEM` |
| Gives the rights | sudo, with one sudoers line for each session user | The service `claude-rc-elevate`, as `LocalSystem` |
| Control channel | The control socket of the instance | The shared control pipe, with the token of the instance |
| Helper | `/usr/local/libexec/claude-rc-elevate` | `bin\claude-rc-elevate.exe` in the install folder |
| Configuration file | `/etc/claude-rc/elevate.json` | `C:\ProgramData\claude-rc-elevate\elevate.json` |
| Used tickets | `/var/lib/claude-rc-elevate/` | `C:\ProgramData\claude-rc-elevate\used\` |
| Audit | syslog | Application log, source `claude-rc-elevate` |
| Path rule | Root must own the program, the folder and every folder above them, and no other user can write them | `SYSTEM`, Administrators or TrustedInstaller must own the program, and no other account can write it |
| Folder | `/` | `System32` |
| `--runas` and `--script` | Supported | Not supported |
| Input and output | Output to the output of `claude-rc sudo`. No input. | The same, but the output must be a file or a pipe |
| Set up with | `claude-rc-launcher elevate install` | `install.ps1 -Sudo` |

## Limits

- One approval runs one command once. A long job needs one approval for each step.
- The ticket does not bind the contents of a file. Use `--script` on Linux to put a whole script into the request.
- The instance name on a request is a claim, not proof. On Windows, all sessions run as one account. A session can read the token of another instance and ask in its name.
- The hub cannot make a ticket, but a compromised hub has other ways to root on a node. Read [Sudo approval](security.md#sudo-approval) for all limits.

## Troubleshooting

- `sudo requests are not set up on this node`: the helper is missing. Run the node setup.
- `this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set`: turn on Allow sudo requests for the instance, and restart it.
- `sudo requests are off for this instance`: turn on Allow sudo requests for the instance.
- `this user may not run the sudo helper`: the sudoers file has no line for the user. Run `elevate install` again with `--user <name>`.
- `INVALID REQUEST` on the authentik page: the blueprint in authentik is older than the node. Update the launcher on the authentik host.
- `the owner refused` or `the request expired`: ask again.

The skill `sudo-access` lists every message of `claude-rc sudo`.
