# Run-as policy: which Linux accounts a node runs sessions as, and for whom

Status: approved by the owner on 2026-12-22 ("Looks good"). Built in the same pull request. **The default changed after
approval** (owner, 2026-12-22: "For backwards compatibility we should default to allowing all users until a node starts
to run as non-root"): a node with no `allowed_run_as` allows every account when its service runs as root, and on
Windows; otherwise only its service user. So the update breaks nothing, and the section "Default for a node with no
list" below is superseded. Step 1 of [issue 229](https://github.com/kbirger/claude-rc-launcher/issues/229) (run the hub
and nodes without root). The open questions were answered with the spec's recommendations: writes only for existing
instances, and the claim merged from user and group attributes.

### Changes made while building it

- **The hub keeps "naming a user needs admin".** The spec dropped that rule when `run_as_claim` is set. The web UI
  shows the selector to admins only, and it sends the default user by name when it shows it, which the hub cannot
  check against the person's list (the hub does not know each node's service user). So the hub carries the list and
  the node decides; a `write` user still cannot name a user. Opening the selector to `write` users is a later step.
- **A long run-as claim is cut, not refused.** Over 32 entries, or a name over 64 characters, the extra values are
  dropped. Dropping only ever allows less.
- **A run-as value in a proof that is not a list counts as an empty list**, never as "no list", so a hub bug can only
  narrow.
- **SSH managed key installs are out of scope.** They use their own account lookup (`accountIdentity`), not the
  instance user switch. Bringing them under the ceiling is a follow-up.
- **Windows:** the node never runs as SYSTEM, so the equivalent of "runs as root" is its administrator service with
  the `<account> (admin)` entry. With no list it keeps both entries. The `(admin)` entry is a name of its own, so a
  list that should offer it must name it.
- The default is set by the entry points (`withDefaultCeiling` in `index.ts` and `index.win.ts`), because only they
  know whether the process runs as root. The config parser leaves the key unset when the file has none.
- `authentik-setup` always adds the `clauderc_run_as` claim to the mapping (an empty list when no attribute is set).
  It does not write `run_as_claim` into the hub config: the owner turns the per-person list on by hand.

## Intent

Today a root node in system scope starts a session as any account that the hub names: `root`, or any account with
UID 1000 or higher (`LinuxInstances.users()`). The hub allows this to every `admin` (`roles.ts`, rows with `user: true`).
So whoever holds the hub's signing key, or finds a bug in the hub, can get a root session on every node.

This spec adds two limits, checked on the node:

1. **A ceiling per node.** `instance.allowed_run_as` lists the Linux accounts that this node runs sessions as. Nothing
   that the hub sends can go past it. It is the only limit that still holds when the hub key is stolen.
2. **A list per person.** The identity provider says which Linux accounts each person may use, in a claim, the same way
   it sends the role today. The hub puts that list into the signed Hub-Proof, and the node allows only accounts that are
   on both lists.

Settled with the owner (2026-12-21 and 2026-12-22, thread "Plan running without root"):

- The run-as policy comes first, before user scope and the hub/local-node split.
- The per-person mapping comes from an authentik claim, the hub copies it into the proof, and the node takes the
  overlap with its own ceiling.
- The actor in the proof is keyed on the stable OIDC `sub`.

## Goals and anti-goals

- One check on the node covers every path that runs as a named account: starting an instance, making a folder,
  cloning, listing folders and GitHub repos as a user, and writes to an existing instance.
- The web UI's user selector shows only accounts the person may use on that node.
- Works with old hubs and old nodes during an update (see "Mixed versions").
- Anti-goal: protecting against a hub key thief beyond the ceiling. The thief can claim to be any person, so the
  per-person list only limits hub bugs and people overreaching.
- Anti-goal: a UI to edit the mapping. People and groups are managed in the identity provider.

## Node: the ceiling

New key `instance.allowed_run_as`: a list of Linux account names, or `["*"]` for any account the node can switch to
(today's behaviour). An entry must be a valid passwd name or `*`; `*` must be the only entry.

The check lives in the one place that resolves a `user` today, `LinuxInstances.target()`. It now also runs for the
default service user, so a ceiling without `root` refuses root even when `service_user = "root"`.

- An account outside the ceiling: `403 run-as not allowed on this node` (not 400, because the request is well formed).
- `users()` returns only accounts in the ceiling, and in the person's list (below). `selectable` is false when one
  account is left.
- **Existing instances.** A write to an instance (stop, start, delete, send to a session, edit permission rules or
  settings, SSH grant requests from it) is refused when the instance's account is outside the ceiling or the person's
  list. Otherwise a stolen key could drive a root session that existed before the ceiling was set. Reads (list,
  transcript, memory) stay allowed; the open question below asks whether reads should be limited too.
- The node writes the decision to its audit line: actor, role, account, and "allowed" or "refused (ceiling|person)".

Windows node: it runs as one account and already refuses `user`. It reads the key; if set, its account must be in it or
it refuses to start instances, with that reason in the log. **[to check during implementation: where the Windows node
reads `[instance]`.]**

## Default for a node with no list (proposal for the owner to confirm)

**Proposal: no `allowed_run_as` means `[service_user]`.**

- A node with the default `service_user = "root"` keeps working exactly as before for sessions started without a
  `user`. It gains nothing until the owner sets a non-root `service_user` or a list without `root`.
- A node where people start sessions as **another** account (for example `service_user = "kirill"` and some sessions as
  `root`, or as `alice`) loses that after the update until `allowed_run_as` lists those accounts. Existing instances of
  those accounts keep running and stay visible, but writes to them are refused until the key is added.
- The config parser refuses unknown keys, so the key cannot be added before the update: an old node would refuse to
  start. The order is: update, then add the key, then restart the node.
- This is a breaking change: the PR title gets `!`, and the commit gets a `BREAKING CHANGE:` footer that says what broke
  and gives the steps (add `allowed_run_as = ["<service_user>", "<other accounts>"]` to `[instance]` and restart, or
  `["*"]` for the old behaviour). The web UI update can still run, so no `MANUAL-UPDATE` footer.

Alternative: no list means `["*"]` (today's behaviour), and a later release flips the default. No break now, but nodes
stay open until someone sets the key.

## Identity provider: the per-person list

New hub key `user_auth.run_as_claim`, default unset: the name of the claim with the person's Linux accounts, for
example `clauderc_run_as`. Unset turns the per-person list off: the hub sends none, and only the role rules and the
node ceiling apply. The claim rides on the existing `role_scope` (`clauderc`), so no new scope is needed **[guess: to
confirm with the CLI and app providers]**.

The claim is one name or a list of names. `userFromClaims` (`auth/user.ts`), which every login mode goes through
(OIDC, proxy JWT, CLI bearer, app sessions), reads it into `User.runAs`. Values that are not valid passwd names are
dropped. When the claim is configured but missing or empty, the person's list is empty, which allows only each node's
service user (if the ceiling has it).

`authentik-setup` extends the existing scope mapping (`authentik/roles.ts`, `mappingExpression`) to also return the
claim, built from a `clauderc_run_as` attribute on the person's groups and on the user, merged. **[to check: whether
user attributes or group attributes alone are enough for the owner.]**

Trusted-network mode has no claims. The hub sends no list there, so only the ceiling applies.

## Hub

- `actStore` carries `{ sub, name, role, runAs? }`. `act_sub` in the proof becomes the OIDC `sub`. A new `act_name`
  carries the username or display name, for audit lines only. Today `act_sub` is the username when there is one
  (`roles.ts`, `actorOf`), and a username may be changeable in the identity provider.
- `signProof` adds `act_run_as` (array) when the actor has a list. Caps: at most 32 entries, each at most 32
  characters; a longer list is a configuration error and the hub refuses the request with 403 rather than truncating.
- `enforceRoles`: when `run_as_claim` is set, a request that names a `user` is allowed for `write` and above if the
  user is in the person's list, and refused otherwise. This replaces "naming a user needs admin" in that mode. With
  the claim unset, today's rule stays. The hub's check is a convenience for clear errors and for old nodes; the node's
  check is the one that counts.
- Work with no person (`system` actor: node watchers, heartbeats) sends no list. Such work must not name a `user`; a
  test walks those call sites. **[to check: none name one today.]**

## Node: reading the proof

`actorOf` in `auth/hubproof.ts` reads `act_run_as` when it is an array of strings (anything else: no list, and an audit
warning). The handlers get it through the `act` context value they already have.

| Caller | Allowed accounts |
|---|---|
| Hub proof with `act_run_as` | ceiling ∩ person's list |
| Hub proof without it (old hub, claim unset, trusted network, `system`) | ceiling |
| Shared secret (`Bearer`) | ceiling |

## Mixed versions

- Old hub, new node: no `act_run_as`, so the ceiling applies. The new default ceiling applies too (see above).
- New hub, old node: the node ignores the new proof fields. The hub's own check still limits people; the ceiling does
  not exist yet. The update order "nodes first, then the hub" (docs/updates.md) avoids this window.

## Tests

- `target()`: ceiling with and without `root`, `*`, the service user outside the ceiling, an unknown account.
- `users()`: filtered by ceiling and by the person's list; `selectable` false with one account.
- Writes to an existing instance whose account is outside the ceiling or the person's list: refused, with the audit
  line. Reads: allowed.
- Proof: `act_run_as` round trip, malformed values ignored, caps refused on the hub.
- `userFromClaims`: string claim, list claim, invalid names dropped, claim configured but missing.
- `enforceRoles`: with the claim set, a `write` user naming a listed account passes and an unlisted one gets 403; with
  it unset, the admin rule stays.
- Config: `allowed_run_as` parsing, `*` alone, invalid names, the default from `service_user`.
- Windows: key set without the node's account refuses instance starts.

## Docs

`docs/configuration.md` (both keys), `docs/authentication.md` (the claim, authentik setup), `docs/security.md` (what
the ceiling protects and what it does not), `docs/multi-host.md` (update order).

## Open questions for the owner

1. The default for a node with no list: `[service_user]` (proposed, breaking for nodes that start sessions as other
   accounts) or `["*"]` (no break, flip later).
2. Should reads of an instance outside the person's list (transcripts, session list) also be hidden, or only writes
   refused? Proposed: writes only, for now.
3. Where the claim comes from in authentik: group attributes, user attributes, or both merged (proposed).
