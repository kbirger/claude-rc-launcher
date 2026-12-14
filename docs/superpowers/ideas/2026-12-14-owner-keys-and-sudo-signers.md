# Owner keys and sudo signers: ideas

Date: 2026-12-14. Status: brainstorming. Nothing here is built. Two points have a decision: the hold-back gap and the features of each setup. The lines marked "Tentative" are where the discussion with the owner stands.

This doc collects the discussion about phase 3 of [the native app idea](2026-12-12-native-mobile-app.md#suggested-order): a sudo ticket that a device key signs, next to the authentik ticket. Phase 2 (more than one SSH unlock, a vault key) is merged as #209.

## The problem with the current surface

Each feature uses a different source of trust today:

| Feature | What it trusts |
|---|---|
| Web and CLI login, roles | Any OIDC provider, or trusted-network mode |
| SSH unlock | Vault slots on the hub: a passkey with PRF or a passphrase, plus the recovery code |
| Sudo approval | authentik only: its passkey page and its pinned signing key |
| Updates | GitHub releases, checked against `SHA256SUMS` |

The owner finds this hard to explain: some parts need authentik, some need any OIDC provider, some need PRF, and some have a fallback of their own. Each new source of trust makes this worse.

## Two layers (tentative)

The idea is to separate two questions that the current surface mixes.

1. Identity: who you are. Any OIDC provider or trusted-network mode answers it. It decides who can use the web UI and with which role. It never opens a key and never approves a command by itself.
2. Owner keys: what proves that the owner agrees to a dangerous action. One list of keys. One enrollment flow adds a key ("add this phone", "add this passkey"). Every dangerous action needs one owner key: an SSH grant, a sudo command, and the change of the list itself.

Each kind of key is one form of an owner key:

- A phone's hardware key (phase 4) is the native form. It is a vault slot for SSH and a sudo signer at the same time.
- A passkey with PRF is the browser form for the vault. A passphrase is the fallback when PRF is missing.
- authentik is the browser form for sudo. Its pinned signing key counts as one owner key on the nodes.

With this model, the answer to "what does feature X need" is short: identity needs any OIDC provider or none, and consent needs an owner key.

## Where the lists live (tentative)

Rule: the part that checks a key keeps the list.

- The hub checks SSH unlocks, so the hub keeps the vault slots (as built in #209).
- Each node checks sudo tickets, so each node pins its sudo signers in `elevate.json`.

The owner does not want different signers on different nodes as a feature. All nodes should trust the same set. The check on each node is only the safety mechanism, because the hub is not trusted to decide who can approve sudo. Separate sets per node would matter only with several tenants.

## The node list of sudo signers

### elevate.json

The authentik fields (`issuer`, `clientId`, `keys`, `approvers`) stay, but become optional. A new optional `devices` list holds one entry for each phone: an id, a name and the public key as a JWK (P-256, ES256). The helper accepts a ticket from any signer that the file holds. The install refuses a file with no signer at all.

A possible later option: an `accept` list (for example `["device"]`) for a node that must require the hardware-key proof even when authentik is present. Leave it out until somebody wants it.

### The first signer

The first signer comes at node setup, as root, as authentik's key does today. `elevate install`, `install.ps1 -Sudo` and `claude-rc node setup --sudo` get a repeatable `--sudo-device-key` flag, next to the authentik flags, so one setup can pin several signers. Each value is checked against a fingerprint that the owner reads on the phone.

A node must never take its first signer from the hub without an approval. That would be trust on first use through the hub: a changed hub could put its own key in first.

### Later changes (tentative)

The owner rejected "a shell on each node for each new phone" as impractical. The proposal:

1. In the web UI, the owner taps Add phone. The new phone shows its fingerprint.
2. The hub makes one change request: "add key X, named Pixel, to nodes a, b and c".
3. The owner approves it once, with a signer that the nodes already trust (authentik's page or a trusted phone). The approval shows the fingerprint and the node list. The owner compares the fingerprint with the new phone.
4. The hub delivers the signed change to each node. Each node's helper checks it like a sudo ticket: a trusted signer, its own name in the node list, a number not used before. Then the helper writes `elevate.json` itself, as root.

A removal works the same way. A node that is offline gets the change later, so a change ticket lives longer than the 5 minutes of a sudo ticket (for example a day) and has its own list of used numbers. The web UI shows each node as done, waiting or expired.

What this costs in trust: anyone who can approve sudo can also add a signer. That is no new power, because a sudo approval can already run the same change as root.

## Options that were considered

### A. Each node pins each signer

Simple, and nothing new is trusted. On its own it needs one root step on each node for each phone. The hub-carried signed change above keeps this trust model and removes that work.

### B. A root key signs the list

Each node pins one or two root keys (for example a phone and a YubiKey in a drawer). The hub, or any other path, carries a list that a root key signed, with a version number and an expiry against old copies. Nothing but a root key can add a signer. Costs: every change needs a root key, and a lost root key means a new pin on each node. More code in the helper.

### C. A public URL, such as a gist

Each node pins a URL, downloads the list over https and keeps the last copy. The hub is not in the path, so a changed hub can neither add a signer nor hold back a removal. Replay of an old version is not possible, because the node always downloads the latest version over https.

Remaining points: a party that can block the node's traffic to GitHub keeps an old list in force (a time limit on the copy helps); GitHub caches raw files for a few minutes; and MFA protects the web login but not tokens, so the account must hold no token or app with the `gist` scope.

Tentative: dropped. It adds GitHub as one more source of trust with its own rules, and it helps only sudo. That works against the goal of one consistent surface.

## The hold-back gap (decided 2026-12-14: known behavior)

The owner decided on 2026-12-14 to document this gap as known behavior and not to address it for now. This includes the false "removed" report below. The user docs must state it, and must tell the owner to remove a lost signer on the node itself with the CLI when the hub may be compromised.

With hub-carried changes, a changed hub can keep a removal away from a node. The removed signer then stays trusted on that node.

Notifying each node directly would close the gap, but it needs every node on the internet or a change made on each node. The owner considers neither practical.

The gap matters only in a narrow case: a signer that the nodes already trusted is compromised, the owner knows it and removes it, and the hub is compromised too. It needs two compromises at once. A lost phone still needs its own lock and biometrics to sign. If the owner knows about both compromises, the owner removes the signer on the node itself with the CLI.

One weak point in "the owner knows": the node reports its list through the hub, so a changed hub can also show "removed" in the web UI. An idea to close this: each node signs its report with a node key that the owner's devices pin, so the hub cannot fake the result. Not planned: the owner chose to leave the gap as known behavior.

## Making authentik optional for sudo

Login already works without authentik. These parts assume authentik for sudo and need changes:

- The hub's `[sudo]` section and its sudo service, which builds the authentik link.
- `claude-rc sudo`, which prints `waiting for approval: <link>`, and the text of the `sudo-access` skill.
- The installers, which require `--sudo-issuer`, `--sudo-client-id` and `--sudo-approver`.
- The node's checks before it allows sudo requests.
- The approvers list, which names authentik users. A device ticket needs no names, because the key is the identity.

Order: an old helper refuses an `elevate.json` without the authentik fields, so each node needs the new helper before such a file is written.

## What each setup can do (accepted 2026-12-14)

The owner accepted this set of features for each setup on 2026-12-14, including no sudo in setups 1 and 3. "Planned" means the direction of this doc and of the native app idea. It is not built.

| | 1. No OIDC, no app | 2. No OIDC, app | 3. Generic OIDC, no app | 4. authentik, no app |
|---|---|---|---|---|
| Login | None. A trusted address acts as the one `admin` user | As 1. The phone reaches the hub over Tailscale or the LAN | Yes, with several users | Yes, with several users |
| Roles | Only `admin` | Only `admin` | `read`, `write`, `admin` from a claim | As 3 |
| CLI | Address check only | As 1 | OIDC login | OIDC login |
| SSH delegation | Passphrase. A passkey with PRF only over https | As 1, plus the phone key as a vault slot (planned) | Passkey with PRF or passphrase | As 3 |
| Sudo | None | Device-key tickets (planned) | None | authentik page with the command |
| Notifications | Web Push only over https | Native push (planned), Web Push over https | Web Push | Web Push |

Notes:

- A browser refuses passkeys on a plain `http` address that is not `localhost`, and Web Push needs an `https` `public_url`. Setups 1 and 2 on plain `http` therefore have neither.
- Setup 3 has no sudo on purpose. A generic IdP can sign a ticket with the request as its nonce, but its login page does not show the command, so the owner would approve blind. The ticket also cannot show that a passkey was used. authentik works because a custom flow shows the command.
- The app on top of setup 3 or 4 adds device-key sudo and native push. With setup 4, authentik and the app are two forms of owner key on the same nodes, and either one approves.
- Sudo is the only feature with a gap in two setups (1 and 3). The app closes it for both. A first-party approval page on the hub could close it for setup 3 without an app, but that page would bring back the trust in the hub UI that the sudo design avoids. Not suggested.

## Open questions

- Is the two-layer model (identity and owner keys) the frame for phase 3 and later phases?
- Does an approval signed by the app replace authentik for the owner's own use, or is it an extra for hubs without authentik? The current suggestion is to keep both.
- How long does a change ticket live, and what does the web UI show for a node that never confirms?
