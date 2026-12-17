# Sudo tickets signed by a device key

Phase 3 of [the native app idea](../ideas/2026-12-12-native-mobile-app.md). Status: approved by the owner on 2026-12-14, with option (a) and decision 12. Nothing is built. Updated the
same day with the owner's later decisions. The discussion behind them is in
[Owner keys and sudo signers](../ideas/2026-12-14-owner-keys-and-sudo-signers.md).

## Intent

Today a sudo approval needs authentik: the helper on the node accepts only an ID token that authentik signed, with
the request in its nonce. This phase adds a second signer: a P-256 key that lives in the secure hardware of a phone and
signs the same request after a biometric check. The Android app of phase 4 holds that key. This phase builds and tests
everything around it with a software key, so the app only has to sign.

What it gains:

- Sudo without authentik: with any IdP, and on a hub in trusted-network mode.
- Proof on the node that a hardware key and a biometric check approved the request. The authentik ticket says
  `amr: ["pwd"]` even after a passkey.
- No passkey prompt loop and no URL size limit. The request no longer travels in an address.

What it does not change: the hub still signs nothing and cannot approve. The authentik path stays as it is, for the
browser.

The frame (tentative, not yet decided by the owner): identity and consent are two layers. Identity (any OIDC provider,
or trusted-network mode) decides who can use the UI and in which role. It never approves a dangerous action by itself.
Consent comes from an owner key. authentik's pinned key and a device key are two forms of owner key for sudo, as a
passkey with PRF and a passphrase are forms of vault slot for SSH. The goal is one consistent surface: "identity needs
any OIDC provider or none, consent needs an owner key".

## Goals and anti-goals

- One set of signers for all of the owner's nodes. Different signers on different nodes are not a feature. The check
  on each node is only the safety mechanism, because the hub is not trusted to decide who can approve. Separate sets
  would matter only with several tenants, which is out of scope.
- No shell on each node for each new phone. The owner called that impractical. A change starts in the web UI.
- Anti-goal: a new source of trust. A design that makes the surface harder to explain (one more service whose account
  or tokens can grant sudo) is a failure even if it works.

## Approaches

The question is where a node learns which devices can approve.

- **A. Each node pins its devices, and changes arrive signed (picked).** Each node keeps the device list in its own
  `elevate.json`. A change starts in the web UI and is approved once by a signer that the nodes already trust. The hub
  carries the signed change, and each node checks it before it writes the file. Nothing new is trusted. The cost is the
  hold-back gap of decision 8.
- **B. A root key signs the whole list.** Each node pins one or two root keys, and the hub carries a list that a root
  key signed, with a version number and an expiry. Only a root key can add a signer. Dropped: every change needs the
  root key, a lost root key means a new pin on each node, and the hub can still hold back a newer list, so it does not
  close the gap of A.
- **C. Each node downloads the list from a public URL, such as a gist.** The hub is out of the path, so it can neither
  add a signer nor hold back a removal. Dropped by the owner: it adds GitHub (the account, its tokens with the `gist`
  scope, its cache) as one more source of trust that helps only sudo, which works against one consistent surface.

## How it works today

- `elevate.json` (root-owned) pins the issuer, the client id, the authentik key (`keys`, a JWK list), the approvers and
  the run-as users. `claude-rc-launcher elevate install` writes it after the owner confirms the key fingerprint.
- The helper builds a canonical request (version 1 on Linux, 2 on Windows). The hub sends it to authentik as the
  `nonce`, authentik shows the command, asks for the passkey and returns an ID token. The hub forwards the token to the
  node, and the session passes it to the helper.
- The helper runs checks 1 to 8 (`ticket.Checker`): signature against the pinned key, issuer, audience, expiry,
  approver, nonce decode, request header (node, user, run-as), request expiry. Then it claims the random number,
  writes the audit line and runs the command (`approval.Run`).

## Decisions

1. **Each node chooses its signers, in `elevate.json`.** The hub never decides which signer a node accepts. The node
   is where the ticket is checked, and its file is root-owned, so a changed hub cannot switch a node to a weaker path.

2. **A device ticket has the shape of the authentik ticket.** It is a compact JWS, ES256, with these claims:
   `iss` = `claude-rc-device`, `aud` = `claude-rc-elevate`, `sub` = the approver name of the device, `nonce` = the
   canonical request in base64url, `iat`, `exp`. The header `kid` names the device. The helper picks the key by the
   issuer: the authentik issuer uses `keys`, `claude-rc-device` uses `devices`. Checks 6 to 8, the used numbers, the
   audit line and the run step stay the same code. The audit line names the device: `approver=kirill device=pixel-9`.

3. **Which signers a node accepts follows from its file.** Only the authentik fields: as today. Only `devices`: no
   authentik needed. Both: either ticket works. Neither: `elevate install` refuses the file. An explicit `accept` field
   (device only, or both together) is left out until someone needs it.

4. **Devices are pinned on each node (option A).** There is no root device and no list that the hub carries. A node
   trusts only keys that sit in its own file. The alternative, one root device that signs a device list, was dropped:
   a hub can hold back a newer list, so a removed phone could keep working on nodes that never see the removal.

5. **The first device comes from the owner, never from the hub.** It is pinned at install with a fingerprint check, the
   same way the authentik key is pinned today: `elevate install --device-key <file> --device-fingerprint <hex>` (or
   `--interactive`). A node that already has authentik can also take its first device through an authentik-approved
   device change (decision 6). There is no trust on first use through the hub.

6. **Later devices come from the web UI, with one approval for all nodes.** A device change is a signed request of a
   new kind: add or remove one device, on a list of nodes. Any signer that a node already trusts can approve it, through
   authentik's page or a trusted device. The hub carries the change to each node. The node's helper checks it like a
   sudo ticket (trusted signer, own name in the node list, not used before, not expired) and only then writes
   `elevate.json` itself. The approval shows the device name, the fingerprint and the node list. The owner compares the
   fingerprint with the one the new phone shows.

7. **A device change lives up to 24 hours.** Offline nodes get it when they come back. A sudo ticket keeps its 5
   minutes. Both use the same used-number store, which keeps a number until it expires.

   authentik's ID token expires after 5 minutes (`access_token_validity: "minutes=5"` in
   `server/src/authentik/sudo.ts`), and check 4 refuses a token 30 seconds after its `exp`. So for a version 3 request
   only, the helper skips check 4 and checks instead that the token `iat` is at most 24 hours ago (with the same 30
   seconds of skew) and that the request `exp` is in the future and at most 24 hours after `iat` (owner decision,
   2026-12-14, option a). authentik's blueprint already refuses a version 3 request with an `exp` over 24 hours, so
   authentik signs the window itself. Sudo tickets (versions 1 and 2) keep every current check. A copy of the token can
   only deliver the same approved change, and each node applies it once. The other options were to raise the token
   life of the sudo application to 24 hours (a live authentik change on every hub), or to let authentik-approved
   changes reach only online nodes.

8. **Removal is honest about its limit (owner decision, 2026-12-14: known behavior, not addressed).** A removal
   travels through the hub like an add, so a changed hub can hold it back from a node. The node reports its list
   through the hub too, so a changed hub can also show the removal as applied. Nothing that the hub carries can fully
   close that, and the case needs two compromises at once: a trusted device and the hub. Notifying each node directly
   would close it, but needs every node on the internet or a change on each node, which the owner does not consider
   practical. The docs say so: after a lost phone, if the hub may be compromised, the strong step is a removal on the
   node itself (`elevate devices remove`, as root). A removal that would leave a node with no signer is refused. A
   node report signed with a node key was considered and is not planned.

9. **Fingerprints are short and the same everywhere.** The fingerprint of a device key is the SHA-256 of its RFC 7638
   JWK thumbprint input, in hex. The UI, the app and the approval show the first 16 hex characters in four groups, in
   large type. The installer compares the full value.

10. **A device change goes to every node with sudo (my call, from the goal of one signer set).** The hub fills the
    node list with every node that reports sudo. The web UI shows the list but offers no subset. A node set up later
    pins the current devices at install, from the list that the owner passes (decision 11).

11. **Several signers at setup.** `--device-key` (with its fingerprint) can repeat, next to the authentik flags, so one
    install pins every current device in one step.

12. **A newer change of a device wins, in any order of delivery (my call, proposed 2026-12-14).** The hub queues
    changes and can deliver them in any order. Without a rule, a changed hub could hold an add and a later removal of
    the same key for an offline node, then deliver the removal first (answer `already`) and the add after it, so the
    removed phone comes back. So each change carries the time it was made (its `iat`), and the node keeps, for each
    `kid`, the time of the newest change it applied, removals included, in `elevate.json` (`changedAt` on a device, and a
    short list of removed `kid`s with their time, kept for 24 hours after the removal). The node refuses a change of a
    `kid` that is not newer than what it already has. Re-adding a removed phone later works, because the new add is
    newer.

13. **The app makes the signing key; the web UI takes no pasted key (owner decision, 2026-12-17).** A person does not
    supply a JWK on the web. The Android app makes its signing key on demand in the phone's secure hardware, where the
    key cannot leave the phone, and sends the public key with `POST /api/sudo/devices`. The Sudo devices page shows no
    Add form and says to add a phone from the app. `POST /api/sudo/devices` stays as it is. The app enrolls through
    it. The software signer of this phase and any later signer that is not the app (for example a hardware key) also
    enroll through it. So a key of your own is possible only through the API or the CLI. `--device-key` at install
    also stays. It takes a JWK file that the app exports, to pin a phone at node setup.

## What each setup can do (accepted by the owner, 2026-12-14)

| | No OIDC, no app | No OIDC, app | Generic OIDC, no app | authentik, no app |
|---|---|---|---|---|
| Login and roles | None. A trusted address acts as the one `admin` | As the first | Yes, roles from a claim | Yes, roles from a claim |
| SSH delegation | Passphrase. Passkey with PRF only over https | As the first, plus the phone key as a vault slot (phase 4) | Passkey with PRF or passphrase | As generic OIDC |
| Sudo | None | Device tickets | None | authentik page |
| Notifications | Web Push only over https | Native push (phase 4), Web Push over https | Web Push | Web Push |

Generic OIDC has no sudo on purpose: its login page does not show the command, so the owner would approve blind. A
first-party approval page on the hub could fill that gap, but would bring back the trust in the hub UI that sudo
avoids. The app on top of generic OIDC or authentik adds device tickets and native push.

## The data

`elevate.json` gains an optional list. The authentik fields become optional together (all or none).

```json
{
  "node": "aihub",
  "issuer": "https://auth.example.com/application/o/claude-rc-sudo/",
  "clientId": "…",
  "keys": [{ "kid": "…", "kty": "EC", "crv": "P-256", "x": "…", "y": "…" }],
  "approvers": ["kirill"],
  "devices": [
    {
      "kid": "d-3f9a…",
      "name": "Pixel 9",
      "approver": "kirill",
      "key": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
      "addedAt": 1797220000
    }
  ],
  "runAs": ["root"],
  "path": "…"
}
```

- `kid` is `d-` plus the first 16 hex characters of the fingerprint. The helper refuses two devices with one `kid`.
- A device change request is a new canonical request kind, version 3:
  `{"v":3,"op":"device-add"|"device-remove","nodes":[…],"device":{kid,name,approver,key},"rand","exp"}`, in the fixed
  field order and encoding of versions 1 and 2. `exp` is at most 24 hours after it was made. For `device-remove`,
  `device` holds only `kid`.
- The hub keeps the enrolled devices in `<state_dir>/sudo/devices.json` (public keys, names, and the last state each
  node reported). It holds no secret.

## The helper (`elevate/`)

- `internal/config`: the `devices` list, the "at least one signer" rule, the unique `kid` rule, and an atomic write of
  `elevate.json` (temp file in the same folder, mode and owner as today, rename).
- `internal/ticket`: `verifySignedClaims` picks the key set by issuer. The device branch checks `aud`, that `sub` is the
  approver of that device, and the expiry. The rest of `Checker` is shared.
- `internal/request`: version 3, the device change, with its canonical form and decode.
- A new subcommand `claude-rc-elevate devices apply <ticket>`. Only root (Linux) or the elevate service (Windows) runs
  it. It checks the ticket, checks that `nodes` holds this node, claims the number, writes the audit line, then
  applies the change. It answers `applied`, `already` (an add of a key that is there, a removal of one that is gone) or
  a refusal.
- `claude-rc-elevate devices list` prints the signers of the node (authentik issuer, device ids, names, fingerprints)
  for the status route.
- `claude-rc-elevate devices remove <kid>`, as root, for the local removal of decision 8.

## Node and hub

- The node's sudo status adds `signers: {authentik: bool, devices: [{kid, name, fingerprint}]}`, read with
  `devices list`. The hub shows it and uses it to offer the right approval path.
- `POST /api/sudo/requests/:id/device-ticket` (hub, admin): the app sends the signed ticket of a sudo request. The hub
  checks only that the request is pending and the ticket is well-formed, then forwards it to the node, exactly like an
  authentik ticket. The first valid ticket wins. The node refuses a second one.
- Device changes on the hub: `POST /api/sudo/devices` (begin an add: name, public key, node list; answers the request
  and the fingerprint), `GET /api/sudo/devices` (the enrolled devices and the state on each node),
  `DELETE /api/sudo/devices/:kid` (begin a removal). Each change becomes a pending approval of the request, through
  authentik's page or a trusted device. After the approval the hub sends the ticket to each listed node:
  `POST /api/sudo/devices/apply` on the node, which runs `devices apply`. The hub retries offline nodes until the
  ticket expires and records `applied`, `waiting` or `expired` for each.
- A hub with no `[sudo]` table can still offer sudo when its nodes accept devices.
- The authentik blueprint gains the version 3 request: its page shows the operation, the device name, the short
  fingerprint and the node list, and its check refuses a version 3 request with an `exp` over 24 hours.

## Install

- `claude-rc-launcher elevate install`: `--device-key <file>` (a JWK file) with `--device-fingerprint <hex>` or
  `--interactive`, `--device-name`, and `--device-approver` (default: the only approver). The authentik flags become
  optional when a device is given. The device flags repeat as a group (decision 11): the nth `--device-fingerprint`,
  `--device-name` and `--device-approver` belong to the nth `--device-key` (my call).
- `claude-rc node setup --sudo` and `install-binary.sh --sudo`: `--sudo-device-key`, `--sudo-device-fingerprint`,
  `--sudo-device-name`. `install.ps1 -Sudo`: `-SudoDeviceKey`, `-SudoDeviceFingerprint`, `-SudoDeviceName`.

## Web UI

- Settings, Sudo devices: the enrolled devices, each with its short fingerprint and a row per node (applied, waiting,
  expired, or missing on a node that never got it). The page has no form to add a device (decision 13). It tells the owner to
  add a phone from the Android app, in the sudo step of Set up this phone. The app makes the key and sends it. Remove
  device starts a removal and says that a lost phone should also be removed on each node by hand.
- The approval of a device change shows its own heading and the warning "This lets the device approve every sudo
  command on these nodes", with the fingerprint in large type.
- Access requests: a sudo request on a node that accepts only devices says "Approve on your phone" and has no authentik
  button.

## A software signer for this phase

`scripts/dev/sudo-device-sign.ts` makes a P-256 key in a file, prints its JWK and fingerprint, and signs a request it
reads from the hub (`--request <id>`), then posts the ticket. It is for tests and for trying the path before the app
exists. It is not a release asset, and the docs say that a key in a file gives none of the hardware proof.

## Docs

- `docs/sudo-approval.md`: signers, device tickets, the device change flow, the removal limit, and the diagrams.
- `docs/security.md`: who the node trusts, the 24-hour token rule of version 3 (decision 7), what the hub can and cannot do (carry, delay, hold back a removal), the
  software signer warning.
- `docs/install.md`, `docs/cli.md`: the new flags. `docs/api.md`: the new routes.

## Tests

- Go, token life of decision 7: an authentik-approved version 3 change applied 6 hours after its token `exp` passes;
  one whose `iat` is over 24 hours ago, or whose request `exp` is past or over 24 hours after `iat`, is refused; a
  version 1 or 2 ticket after its token `exp` is still refused.
- Go: a device ticket that passes; a wrong `kid`, a wrong `aud`, a `sub` that is not the device's approver, an
  authentik-issued token that names a device `kid`, a device ticket on a node with no devices, an expired one. Version
  3: canonical form vectors, a node not in the list, `exp` over 24 hours, an add of an existing key (`already`), a
  removal that would leave no signer, a replay, an atomic write that fails half way (old file stays).
- Installer: the device flags, the fingerprint mismatch, a file with no signer.
- Hub: the device-ticket route (pending only, forwarded once), device changes with an offline node that catches up and
  one that expires.
- Web: the Sudo devices card, the device change approval, the "approve on your phone" request.
- Blueprint: version 3 shown and checked.

## Non-goals

- The app, its push relay and its biometric prompt (phase 4).
- A root device with a signed list (approach B), a list from a public URL (approach C), and an explicit `accept`
  field.
- Different signer sets on different nodes, and several tenants.
- SSH certificates (phase 5).

## Open questions

- None at the moment.

## Settled after the builder check

- **Device-only nodes are allowed.** The accepted setup table has sudo by device tickets in "No OIDC, app", so a node
  can have devices and no authentik fields. authentik is not a required second signer. If every phone of such a node
  is lost, the node has no signer that can approve. The repair is the install step again, as root, with the new
  phone's key. The docs say so, next to the removal limit of decision 8.
