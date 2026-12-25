# Sudo approval

Sudo approval lets a Claude Code session run one command with full rights on its node, with your approval. On a Linux node the command runs as root. On a Windows node it runs as `SYSTEM`. You approve each command after you read the exact command. You approve on the authentik page with a passkey, or with a device key: a key on a phone that the node trusts.

Without it, a session has no rights of its own. With it, the session still has no rights. It can only ask, and each approval runs one command once.

This page explains the setup, the use and the design. The details of each step are on other pages, and this page links to them.

## How it works

These terms are used on this page:

- The hub is the machine that runs the web UI.
- A node is a machine that runs sessions. The hub itself is the node `local`.
- An instance is one `claude remote-control` server. Its sessions run on one node.
- The helper is `claude-rc-elevate`, a small Go program on the node. It builds a request, checks a ticket and runs the command.
- A request is the exact command, in a fixed text form, with the node, the user, the folder and an end time.
- A ticket is a signed token that holds the request. Authentik signs an ID token, or a device signs a device ticket.
- A signer is a key that the node trusts to sign tickets. The node knows its signers from its own configuration file, `elevate.json`. Read [Signers](#signers).
- A device is a phone, or a key in a file for tests, whose public key the node pins as a signer.

The flow with authentik has six steps:

1. A session runs `claude-rc sudo -- <command>`. The helper turns the command into a request.
2. The node sends the request to the hub. The hub sends you a push message, and the request shows on the Access requests page.
3. You open the link. Authentik shows the command, and asks for your passkey.
4. Authentik signs a ticket that holds the request. The hub carries the ticket back to the session.
5. The helper checks the ticket against the public key of authentik that is pinned on the node. It also checks that the ticket was not used before.
6. The helper runs the command. On Linux, sudo starts the helper as root. On Windows, the elevate service, which runs as `SYSTEM`, starts the command.

With a device, steps 3 and 4 change. The device reads the request from the hub, shows the command, and signs a device ticket after a check of the owner. The device sends the ticket to the hub, and the hub carries it to the session. Steps 5 and 6 are the same.

The hub never signs anything in this flow. It cannot make, change or reuse a ticket. Read [Sudo approval](security.md#sudo-approval) for the guarantee and the limits.

## Signers

Each node decides which signers it accepts. The list is in its `elevate.json`, which only root (or an administrator on Windows) can write. The hub never chooses a signer for a node.

| `elevate.json` holds | The node accepts |
|---|---|
| The authentik fields only | Tickets from authentik, as before |
| Devices only | Device tickets only. The node needs no authentik. |
| Both | Either kind of ticket |
| Neither | Nothing. The helper refuses such a file. |

The authentik fields are `issuer`, `clientId`, `keys` and `approvers`. They are all there or all absent. The helper refuses a file with only some of them.

A device has these fields in `elevate.json`:

- `kid`: the device id. It is `d-` and the first 16 hex characters of the fingerprint.
- `name`: a name that you choose, for example `Pixel 9`.
- `approver`: the name that the device signs as. The audit line shows it.
- `key`: the public key, an EC P-256 JWK.
- `addedAt` and `changedAt`: the time of the add and the time of the newest change of this device, in seconds.

The file also has a list `removed` of `{kid, at}`. It names each device that a change removed, with the time of that change. The helper keeps an entry for 24 hours (86400 seconds). Read [The order of changes](#the-order-of-changes).

The fingerprint of a device key is the SHA-256 of its RFC 7638 thumbprint input (`{"crv":…,"kty":"EC","x":…,"y":…}`), in lowercase hex. The web UI, the phone and the approval page show the first 16 hex characters in four groups of four, in large type. The installer compares all 64 characters.

A device ticket has the shape of the authentik ticket. It is a compact JWS, signed with ES256, with these claims:

- `iss` is `claude-rc-device`, and `aud` is `claude-rc-elevate`.
- `sub` is the approver of the device. The helper refuses a ticket whose `sub` is not the approver of that device.
- `nonce` is the request in base64url, as for authentik.
- `iat` and `exp` are the times of the ticket.
- The header `kid` names the device.

The helper picks the key by the issuer. The authentik issuer uses only the authentik key. `claude-rc-device` uses only the devices. The helper refuses an authentik token whose header names a device. After the signature, the checks are the same for both kinds. The audit line of a device ticket adds `device=<kid>` after `approver=<name>`.

## Set up

Do these setups in order. You need the `admin` role for the authentik setup, for the devices and for the approvals. You need the `write` role for the instance setting.

A node needs at least one signer: authentik, a device, or both. Skip the authentik setup if the nodes use devices only.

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

### The first device

The first device of a node comes from you at the install, never from the hub. Export the public key of the device from the app as a JWK file, and its full fingerprint from the device itself. Then give both to the install step, next to the authentik values or without them:

```sh
sudo claude-rc-launcher elevate install \
  --user alice \
  --device-key pixel.jwk --device-fingerprint <64 hex characters> --device-name "Pixel 9"
```

```powershell
.\install.ps1 -Sudo -SudoDeviceKey pixel.jwk -SudoDeviceFingerprint <64 hex characters> -SudoDeviceName "Pixel 9"
```

The device flags repeat as a group, so one install can pin every current device. A node that has authentik can also get its first device through a device change that you approve on the authentik page. Read [Device changes](#device-changes). Read [The sudo node files](install.md#the-sudo-node-files) for every device flag.

A hub without authentik can still carry device tickets. It needs `public_url` in its configuration, because the node gets the link `<public_url>/access` for the request. A hub without authentik and without `public_url` refuses every sudo request.

For tests, `scripts/dev/sudo-device-sign.ts` makes a key in a file and signs with it. Read [A software signer for tests](cli.md#a-software-signer-for-tests).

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

On a node that accepts only devices, the request row on Access requests shows "Approve on your phone" and has no Open button. Approve the request on the device. The device sends its ticket to the hub with `POST /api/sudo/requests/:id/device-ticket`. The first valid ticket wins. On a node that accepts both, you can use either way.

Read [Access requests](web-ui.md#access-requests) for the page.

## Device changes

A device change adds one device to every node, or removes one device from every node. You start it in the web UI, and a signer that the nodes already trust approves it once. The hub carries the approved change to each node. The helper on each node checks it like a ticket and only then writes `elevate.json` itself. The hub never writes the file.

### Add or remove a device

1. Open Settings, then Sudo devices. Read [Sudo devices](web-ui.md#sudo-devices).
2. Add a phone from the Android app: on its This phone page, press "Approve sudo with this phone" (the phone must have joined first, which gives it its key). The app sends the public key of its hardware key with `POST /api/sudo/devices` and checks the fingerprint that the hub answers. The add then waits for one approval. When a node of the add has authentik, This phone shows Approve with authentik: it opens the authentik page of the add in a Chrome tab, where you check the fingerprint and approve with your passkey, and the tab comes back to the app. Otherwise approve the add on Access requests with a phone that already approves sudo. You can also pin the key of a device at node setup (`--sudo-device-key` or `--device-key` with a key file). For tests, use the dev signer script (`scripts/dev/sudo-device-sign.ts add`), which sends the key with `POST /api/sudo/devices`. The web page has no form and no field for a key. To remove, press Remove on the card of the device.
3. The hub makes a change request for every node that reports sudo. The web UI shows the list of nodes, but it offers no subset. A node that you set up later gets the current devices from its install flags, or from a new add for that node alone. Read [A node that misses a device](#a-node-that-misses-a-device).
4. The change waits on Access requests, with the warning "This lets the device approve every sudo command on these nodes" for an add. Approve it on the authentik page (Open, which goes through the hub page `/sudo/open/<change id>`), or with a device that the nodes already trust. Open shows when a node of the change reports authentik. A new device cannot approve its own add. The hub also sends a push message, `Sudo device change`, with the device name and the nodes; it closes when the change ends. In the Android app, its Approve opens the change on Access requests.
5. The hub sends the approved change to each node with `POST /api/sudo/devices/apply`. The node runs `claude-rc-elevate devices apply <ticket>` and answers `applied`, `already`, a refusal, or an error that may pass.

The hub records a state for each node: `applied`, `already`, `waiting`, `expired` or the refusal. It tries a `waiting` node again every 60 seconds, and at once when the node comes back online. It does not try a refusal again. A refusal is final: the check of the ticket failed, or the node decided against the change (for example `a newer change of this device was applied` or `the node would have no signer`). Any other error leaves the node `waiting`, for example a timeout, a locked `elevate.json` or a save that failed. The node does not use up the ticket in that case, so the next try applies it. A node that stays offline until the change ends shows `expired`. You can start the same add again later. A node that has the device answers `already`.

The window of a change counts from when the change began, not from the approval. A change that waited 20 hours for approval has 4 hours left to reach the nodes.

The hub refuses a removal at once, with 409, only when every node with sudo reported no authentik and the device as its only device. If only some nodes are in that state, the removal begins on every node. Each of those nodes refuses it for good with `the node would have no signer`, and the other nodes remove the device. A lost phone that is the only signer of a node therefore stays on that node. To remove it there, run the install step again as root on the node with another device or with authentik, then remove the phone by hand. Read [A node with devices only](#a-node-with-devices-only). Or remove the host from the hub.

### A node that misses a device

A change names its nodes, and each node checks that it is named. So a node that gets sudo devices after a device was added (a new node, or a node that updated its helper later) never receives that add, and an old approval cannot be sent to it again. The hub finds such a node from the device list that the node reports, and begins a new add of the enrolled device for that node alone:

- The hub begins it by itself when it starts and when a node comes online. The add has `by` set to `hub (catch-up)`, and the push message `Sudo device change` names the device and the node.
- You approve it once, like any add, with a signer that the node already trusts: authentik, or another device that the node pins. The device of the add cannot approve it, because the node does not trust it yet.
- If you deny it, or it expires without an answer, the hub does not begin it again for that device and node. The hub keeps that in `devices.json` until the device is removed.
- You can still begin it yourself: the card of the device on the Sudo devices page, and This phone in the app, show "Add to <nodes>" (`POST /api/sudo/devices/:kid/catch-up`).
- A node that has no authentik and no other device cannot check any approval. The hub begins nothing for it, and the card names it. Pin the device there with the install step. Read [The first device](#the-first-device).

The hub judges only a node that reported its device list. It leaves out a node that an approved add still waits for, and a device whose change waits for approval.

### Devices pinned on a node

The Sudo devices page also shows the devices that nodes report and the hub has not enrolled, with the note "Pinned on the node". Such a device was pinned when the node was installed, or its removal was approved and no node applied it, so the hub dropped it from its own list. The card names the nodes that hold the device. Remove works as for an enrolled device. The hub has no key of such a device, so it can only check the device id of a ticket that the device signs: each node checks the signature.

### A mixed fleet

Each node accepts only the signers of its own `elevate.json`. In a fleet where some nodes have authentik and some have devices only, the hub sends a change to every node with sudo:

- An approval on the authentik page works on the nodes with authentik. A node with devices only refuses it for good.
- A device approval works on the nodes that have that device. A node without the device refuses it for good.

So approve a change with a signer that every node of the change trusts. The node states of the change show which nodes refused it.

The hub keeps the enrolled devices and the changes in `<state_dir>/sudo/devices.json`. The file holds public keys, names and states, and no secret. The hub keeps a finished change for 7 days after its end time.

An added device enters the device list of the hub after the first node answers `applied` or `already`. A removed device leaves the list as soon as you approve the removal. The node states of the change show how far it got.

### The 24-hour window

A device change lives up to 24 hours, so an offline node gets it when it comes back. A sudo request keeps its 5 minutes.

Authentik signs an ID token that ends after 5 minutes. For a change request only (version 3), the helper does not check the end time of the token. It checks these points instead:

- The token `iat` is at most 24 hours ago, with 30 seconds of clock skew, and not in the future.
- The `exp` of the request is in the future and at most 24 hours after the token `iat`.

The authentik page refuses a change request whose `exp` is more than 24 hours ahead, so authentik signs the window itself. A sudo ticket (version 1 or 2) keeps every check, also the end time of the token. A copy of a change token can only deliver the same approved change, and each node applies it once.

### The order of changes

The hub can deliver changes in any order. So the node keeps, for each device id, the `iat` of the newest change that it applied: `changedAt` on a device, and `at` in the list `removed`. The node refuses a change of a device that is not newer, with `a newer change of this device was applied`. On a tie, a removal wins.

An example: you add a phone, and later you remove it. A node is offline for both. If the removal arrives first, the node records it. The older add arrives after it, and the node refuses it, so the removed phone does not come back. A later add of the same phone works, because it is newer.

These answers are not errors:

- An add of a key that is there answers `already`.
- A removal of a device that is not there answers `already`, and the node records the removal.
- The same ticket a second time, for example after a lost answer, answers `already` and changes nothing.

The node refuses a removal that would leave it with no signer, with `the node would have no signer`.

### A lost phone

A removal travels through the hub like an add. A compromised hub can hold a removal back from a node. The node reports its device list through the hub too, so a compromised hub can also show the removal as `applied`. This is known behavior. It does harm only when a device is lost too, so it needs two failures at once: a lost device and a compromised hub.

If the hub can be compromised, remove a lost phone on each node by hand too. Find the device id with `devices list` (or in the output of `claude-rc-launcher elevate status`), then remove it, as root on Linux:

```sh
sudo /usr/local/libexec/claude-rc-elevate devices list
sudo /usr/local/libexec/claude-rc-elevate devices remove d-3f9a0c1b2d4e5f60
```

On Windows, run the same commands with `claude-rc-elevate.exe` in the `bin` folder, in an elevated PowerShell. A removal by hand writes an audit line `device-remove-local kid=...`. It also refuses to remove the last signer.

### A node with devices only

A node can have devices and no authentik. If every phone of such a node is lost, no signer can approve a change, and the last device cannot be removed. Pin the new phone first: run the install step again as root (or as an administrator on Windows) with the key of the new phone. The install keeps the devices that are there. Then remove the lost phone by hand with `devices remove`.

## Architecture

This section shows the parts of sudo approval and how one approval moves between them. The diagrams use Mermaid. GitHub renders them.

### Parts

The session and the node use the same control channel as [SSH delegation](ssh-delegation.md#architecture). The hub carries the request to the signer and the ticket back. The trust is between the signers and the helper: the helper trusts only the authentik key and the device keys that are pinned in its configuration file.

```mermaid
flowchart TB
  subgraph Node["Node"]
    S["Session: claude-rc sudo"]
    C["Control channel of the instance"]
    N["Node service"]
    E["Helper claude-rc-elevate"]
    F[("elevate.json: authentik key, devices, approvers, users")]
  end
  subgraph Hub["Hub"]
    H["Sudo service"]
    D[("sudo/devices.json: enrolled devices, changes")]
  end
  P["Owner: browser"]
  A["authentik: sudo application, passkey"]
  M["Device: phone with a device key"]

  S -- "request, then wait" --> C --> N
  N -- "sudo.request event on GET /api/events" --> H
  H -- "POST /api/sudo/requests/:id/link, ticket or reject" --> N
  H -- "push message" --> P
  P -- "approve with passkey" --> A
  A -- "ticket: ID token signed by authentik" --> H
  M -- "device ticket: signed by the device key" --> H
  H -- "POST /api/sudo/devices/apply: approved change" --> N
  N -- "claude-rc-elevate devices apply" --> E
  H --- D
  S -- "ticket" --> E
  F -. "checks against" .-> E
  E -. "writes devices" .-> F
```

### One device change

The diagram shows an add on one node. A removal takes the same path.

```mermaid
sequenceDiagram
  autonumber
  participant O as Owner, web UI
  participant H as Hub
  participant T as Trusted signer: device or authentik
  participant N as Node
  participant E as Helper (root, or the SYSTEM service on Windows)
  O->>H: POST /api/sudo/devices: name, public key
  H->>H: Ask each node for its signers. Make a version 3 request for every node with sudo
  H-->>O: The change, with the short fingerprint
  O->>O: Compare the fingerprint with the new phone
  T->>H: GET /api/sudo/devices: the change and its nonce
  T->>T: Show the device name, the fingerprint and the nodes. Sign
  T->>H: POST /api/sudo/devices/changes/:id/device-ticket
  H->>N: POST /api/sudo/devices/apply, with the ticket
  N->>E: claude-rc-elevate devices apply, with the ticket
  E->>E: Check the signer, the node list, the 24-hour window and the order
  E->>E: Claim the random number, write the audit line, write elevate.json
  E-->>N: applied, already or a refusal
  N-->>H: The answer
  H->>H: Record the state of the node. Retry offline nodes until the end time
```

These points belong to the diagram:

- In step 2, the hub fills the node list with the node names that the nodes report. A node name that two hosts report stops the change.
- With authentik, steps 5 to 7 are the authentik page instead: Open on Access requests, then the passkey. The hub gets the ticket at `/sudo/callback`.
- In step 11, the helper checks the ticket in this order, then applies the change in memory, claims the number, writes the audit line and saves. A save that fails after the claim leaves the number used. The node shows a refusal, and you approve the change again.
- The helper writes `elevate.json` atomically: a temporary file in the same folder, then a rename. A crash leaves the old file whole.
- The audit line is `device-change op=<op> kid=<kid> name=<name> nodes=<nodes> approver=<sub>`. Only an add has `name`. The line ends with `device=<kid>` when a device approved the change. The texts are in JSON quotes, so a name cannot fake another field.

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
  S->>E: sudo -n claude-rc-elevate run with the ticket, now as root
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

A device change is version 3. It has the same fixed order and encoding:

| Field | Version 3 (device change) |
|---|---|
| `v` | `3` |
| `op` | `device-add` or `device-remove` |
| `nodes` | The node names of every node with sudo, with no duplicate |
| `device` | For an add: `{"kid","name","approver","key":{"crv","kty","x","y"}}` in this order. For a removal: `{"kid"}` only. |
| `rand` | 16 random bytes |
| `exp` | The end time, at most 24 hours after the request was made |

The helper of each node accepts a change only if its own node name is in `nodes`. For an add, `kid` must be the id of `key`, and the key must be a point on P-256.

The helper accepts a ticket only if all of these are true:

- The signature is ES256 and matches a pinned public key and its key id: the authentik key for the authentik issuer, a device key for `claude-rc-device`.
- For authentik, the issuer and the client id are the values of `elevate.json`, and the user who approved (`sub`) is in the list of approvers.
- For a device, the audience is `claude-rc-elevate`, and `sub` is the approver of that device.
- The request in the ticket has the right version, and names this node, the calling user and an allowed run-as user.
- The request and the ticket have not expired. The helper allows 30 seconds of clock skew. A version 3 change uses the rule of [The 24-hour window](#the-24-hour-window) instead.
- The random number of the request was not used before. The helper keeps the used numbers until they expire. Sudo tickets and device changes share this list.

The helper writes its audit line before it runs the command. On Linux the line goes to syslog. On Windows it goes to the Application log, source `claude-rc-elevate`. If it cannot write the line, it does not run the command.

### The authentik blueprint

The authentik page that shows the command is part of the sudo flow. Its fields and its check run as small Python expressions in authentik. These expressions must read the request versions that the nodes send. Version 2 came with Windows sudo. Version 3 came with device changes. For version 3, the page shows Add device or Remove device, the device id and the node list, one node on each line. An add also shows the device name, the approver, the short fingerprint and the warning "This lets the device approve every sudo command on these nodes". The check refuses a version 3 request whose `exp` is more than 24 hours ahead, and any other `op`.

```mermaid
flowchart LR
  R["Release: claude-rc-sudo-blueprint.yaml"] -- "update of the launcher on the authentik host" --> U["Update agent, as root"]
  U -- "check against SHA256SUMS, write sudo.yaml" --> B[("Blueprint folder of authentik")]
  B -- "authentik applies the blueprint" --> A["Sudo flow: show, check, validate"]
  U -. "read back with a view-only token" .-> A
```

The update agent writes the blueprint only on the host that has the `[authentik_blueprint]` table in its configuration file. It keeps the old file as `/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev`. It reads the flow back for up to 90 seconds to make sure that authentik applied it. It reports a hand edit in authentik, but it does not repair it. Read [Keep the sudo objects in step with the release](authentication.md#keep-the-sudo-objects-in-step-with-the-release).

If the blueprint is older than a node, authentik refuses the request of that node with `INVALID REQUEST`. Update the authentik host first. A blueprint from before device changes also refuses every version 3 request.

### Linux node and Windows node

| Part | Linux node | Windows node |
|---|---|---|
| Runs the command as | root, or a user of the run-as list | `SYSTEM` |
| Gives the rights | sudo, with one sudoers line for each session user | The service `claude-rc-elevate`, as `LocalSystem` |
| Control channel | The control socket of the instance | The shared control pipe, with the token of the instance |
| Helper | `/usr/local/libexec/claude-rc-elevate` | `bin\claude-rc-elevate.exe` in the install folder |
| Configuration file | `/etc/claude-rc/elevate.json` | `C:\ProgramData\claude-rc-elevate\elevate.json` |
| Device changes | `claude-rc-elevate devices apply`, run by the node service as root | The pipe operation `devices-apply` of the elevate service |
| List and remove by hand | `devices list` and `devices remove <kid>`, as root | The same, in an elevated PowerShell |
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
- A compromised hub can hold back the removal of a device from a node, and show it as applied. Read [A lost phone](#a-lost-phone).
- On Linux, the node service must run as root to apply a device change. If it does not, the node reports no signers, so later changes leave it out. A change that already includes the node gets the error `the node service does not run as root`. That error is not a refusal, so the node stays `waiting` and shows `expired` when the change ends.

## Move to device signers, and back

A helper from before device signers reads `elevate.json` strictly. It refuses a file with the fields `devices` or `removed`, so it refuses every ticket. Update every node before you add a device. An update of the launcher also installs the helper of the same release. Read [Updates](updates.md).

A node with a helper or a Windows service from before this release cannot list its signers. The hub of this release shows such a node as "no sudo" until you update the node.

After a device was added to a node, a rollback of the helper alone breaks sudo on that node. An update to an older release installs the old helper too. Keep a copy of `elevate.json` from before the first device. To roll back, put that copy back, then install the old helper. On Linux, the copy must belong to root with mode 644.

## Troubleshooting

- `sudo requests are not set up on this node`: the helper is missing. Run the node setup.
- `this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set`: turn on Allow sudo requests for the instance, and restart it.
- `sudo requests are off for this instance`: turn on Allow sudo requests for the instance.
- `this user may not run the sudo helper`: the sudoers file has no line for the user. Run `elevate install` again with `--user <name>`.
- `INVALID REQUEST` on the authentik page: the blueprint in authentik is older than the node. Update the launcher on the authentik host.
- `the owner refused` or `the request expired`: ask again.
- `node <id> accepts no device tickets and the hub has no authentik`: the hub has no authentik, and the node has no device. Pin a device on the node.
- `INVALID REQUEST` on the authentik page for a device change: the blueprint in authentik is from before device changes. Update the launcher on the authentik host.

A node state of a device change on the Sudo devices page can show a refusal of the helper:

- `a newer change of this device was applied`: the node has a newer change of this device. Read [The order of changes](#the-order-of-changes).
- `the node would have no signer`: the change removes the last signer of the node. If the device is still in your hand, pin another device on the node first and start the removal again. If the device is lost, read [A node with devices only](#a-node-with-devices-only).
- `node is not in the change`: the node name in `elevate.json` is not in the change. A node that you set up after the change started needs a new change.
- `token is too old`: the change was approved more than 24 hours ago. Start it again.

The skill `sudo-access` lists every message of `claude-rc sudo`.
