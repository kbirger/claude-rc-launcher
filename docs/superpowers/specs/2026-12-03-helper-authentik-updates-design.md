# Helper and authentik updates (design, 2026-12-03)

This document comes from the ideas file `/root/ideas/claude-rc-launcher-trusted-updater-IDEAS.md` and a design talk with the owner on 2026-12-03. It builds on the sudo approval code on `feat/sudo-approval` (PR #60), which is not merged yet. This branch starts from that branch.

## Intent

The owner has two goals for sudo approval and updates:

- Goal 1: the web UI updates every component. Today the hub, the agent, SSH and the `claude-rc` client update from the UI. The sudo helper (`claude-rc-elevate`) and the authentik expressions of sudo approval do not. Each node needs `claude-rc-launcher elevate install` by hand after a release that changes the helper. An expression change needs `authentik-setup --sudo --apply` by hand, with an admin token.
- Goal 2: a compromised hub cannot reach root on a node without an approval by the owner on the authentik page.

This work meets goal 1. For goal 2, it makes only the two helper fixes that protect something today. While the agent and the hub run as root, a compromised hub can start a root session, so other goal 2 work protects nothing yet. That work waits for a later project that takes root away from the hub and the agent.

## Goals

- A node update from the UI also updates the sudo helper, on every Linux node where `elevate install` ran once.
- A node update on the authentik host also brings the three sudo expressions to the version of the release. After a one-time setup by hand, no person runs `authentik-setup` again for an expression change.
- The Updates page shows the result of the helper and authentik steps, as it shows the agent and the client today.
- The helper closes standard input, and it refuses a program or a folder that a user other than root can write.

## Non-goals

- Signed releases, a rule that accepts only builds from `main`, and an approval for test builds or rollbacks. They wait for the project that drops root.
- A separate Go updater. The existing update code in the agent does the work.
- A hub or agent that runs without root.
- Changes to the authentik flow, its stages, its keys or its providers through updates. Only the text of the three expressions changes. A structure change still needs `authentik-setup` by hand.
- The helper on Windows. Windows nodes have no sudo and no helper.

## Anti-goals

These make the work a failure, even if it works:

- Any part of the system holds an authentik token that can write. The updater reads authentik with a view-only token.
- The hub installs a file itself. The hub only sends a version to each agent, as today.
- An update changes the helper config (`/etc/claude-rc-elevate/...`) or the sudoers file. Only `elevate install` changes them.
- A node runs a helper and an agent from different releases after a successful update.

## Constraints from the code today

- The release workflow already publishes the helper as `claude-rc-elevate-linux-x64` and `claude-rc-elevate-linux-arm64`, with their sums in `SHA256SUMS` (`scripts/ci/compile-binaries.sh`).
- `elevate install` downloads the helper for the agent's own version and writes it to `/usr/local/libexec/claude-rc-elevate` through a temporary file and a rename, owner root (`server/src/sudo/node/ElevateInstaller.ts`, `LinuxElevateMachine.ts`).
- The node update (`createServiceUpdater` in `server/src/platform/linux/update.ts`) runs in the agent as root. It downloads the agent and the clients, checks each sum against `SHA256SUMS`, installs the clients, installs the agent with a `.prev` copy, and starts a watchdog. The watchdog puts the old agent back if the new one does not stay active for 30 seconds.
- The UI shows the steps `downloading`, `verifying`, `installing-client`, `installing`, `restarting`, `failed` and `up-to-date`, and the log lines of each update (`docs/updates.md`).
- The helper answers `version` with its build version.
- `authentik-setup` creates two prompt fields and one expression policy that hold the three expressions (`server/src/authentik/sudo.ts`): the fields with the keys `sudo_display` (show) and `sudo_check` (check), and the policy with the validate expression. Their names come from the setup settings.
- The blueprint test (`/root/ideas/sudo-approval-build/blueprint-spike.md`) showed:
  - Authentik applies a blueprint file in its blueprint folder by itself, within about 20 seconds after `mv` replaces the file.
  - A write in place is not atomic, so the watcher can read half a file.
  - With the label `blueprints.goauthentik.io/instantiate: "false"`, authentik does not apply a file that `mv` replaced.
  - The task log of authentik always says "finished without errors". Only the `status` of the blueprint instance shows an error.
  - The spike generator `gen-blueprint.ts` writes each expression as a YAML literal block and refuses carriage returns, untrimmed text and trailing spaces.
- Any authentik token that can change an expression is equal to an admin, because authentik runs an expression as plain Python (`/root/ideas/sudo-approval-build/expression-rights-spike.md`).

## Approaches

Three ways to build goal 1 were considered.

1. Extend the node update. The same update installs the helper of the same release and, on the authentik host, moves the release's blueprint file into the authentik blueprint folder. A view-only token reads the expressions back. This reuses the download, the sum check and the progress steps, and no part holds a write token.
2. The same for the helper, but authentik changes through its API with a write token on the authentik host. This does not depend on the authentik file watcher. But it adds a standing admin-equal token on the host of a root hub, and it brings the write logic of `sudo.ts` into the update path.
3. The agent runs its own `elevate install` again after each update, with stored settings. This reuses the most code. But each update rewrites the helper config and the sudoers file, and a failed machine check can block an update for an unrelated reason.

The owner picked approach 1, with the blueprint file.

## Design

### Part A: helper fixes (on PR #60)

These changes go on `feat/sudo-approval`, so that PR #60 merges with them.

Standard input:

- Before `exec`, the helper replaces its standard input with `/dev/null`. A command that asks a question gets end of file. Commands use their own flag to answer, for example `apt-get -y`.
- `cli/src/sudocmd.ts` still starts `sudo` with `stdin: "inherit"`, so the helper can show its own messages. The helper, not the CLI, closes the input, because the hub controls the CLI's process.

Writable paths:

- The helper finds the real path of the program, with every link resolved. The program file and every folder above it must be owned by root and must not be writable by the group or by others. A folder with the sticky bit, such as `/tmp`, counts as writable.
- The same rule applies to the working folder of the request (`cwd`).
- A request that breaks a rule is refused before the ticket is claimed, with a message that names the path and the reason. The audit line is written only for a command that starts.
- Because a session folder belongs to the session user, a request from it is refused. `claude-rc sudo` therefore sends `/` as the working folder by default. A request that needs a file from the session folder names it with an absolute path, and the owner sees that path on the page.
- Known limit: the rule covers the program and the folder, not the files that the program reads. `sudo bash /home/u/x.sh` passes, because `bash` is root-owned. The authentik page shows the path, and the owner decides.

### Part B: the helper in the node update

- The update installs the helper only when `/usr/local/libexec/claude-rc-elevate` exists. A node without `elevate install` gets no helper.
- The order inside one update:
  1. Download and check the agent, as today.
  2. Download and check the helper of the same release, `claude-rc-elevate-linux-<cpu>`.
  3. Install the clients, as today.
  4. Install the helper (new step `installing-helper`).
  5. Install the authentik blueprint, on the authentik host only (Part C).
  6. Install the agent and start the watchdog, as today.
- The helper install:
  - If the sum of the installed helper equals the new one, log `the helper is up to date` and go on.
  - Otherwise copy the old helper to `claude-rc-elevate.prev` in the same folder, write the new one through a temporary file and a rename, mode as `elevate install` sets it, owner root. Use the same write code as `LinuxElevateMachine`.
  - Run the new helper with `version`. If it does not answer the release version, put `.prev` back.
- If the helper download, the sum check or the install fails, the update stops with `failed` before the agent changes. The installed clients stay. This keeps the helper and the agent of a node in the same release.
- If the watchdog later puts the old agent back, the new helper stays. So a helper must keep working with the agent and the CLI of the release before it. The helper does not talk to the agent, so this rule mostly binds the request format of the CLI and the expressions.
- The update report gets a helper entry: `up-to-date`, `updated` (with from and to) or `failed` (with the error). The Updates page shows it next to the client entries.
- Top-level status (my call): the existing values stay, and no new value is added. A helper update without an agent change counts like a client update, so the status is `clients-only`. A helper failure gives `failed`, as a client failure does. An authentik failure does not change the top-level status. Its own entry carries `failed`, and the Updates page shows that entry in the error color.

### The first release with this work

The old agent runs the update, so the release that adds Part B and Part C is installed by an agent without them. After that update, a node runs the new agent with the old helper and the old expressions, until the next update. My call: accept this and document it. The release notes say to run `elevate install` on each node and `authentik-setup --sudo --apply` once, or to update twice. The anti-goal about mixed releases applies from the second update on. The Part A fixes reach the nodes the same way, because they are in PR #60, before any of this exists. No install path at agent start is added.

### Part C: authentik through a blueprint file

Release:

- CI generates `claude-rc-sudo-blueprint.yaml` from the three files in `server/src/authentik/expressions/`. The generator comes from the spike and keeps its checks. It goes into `SHA256SUMS` like every other release file.
- The blueprint names only the two prompt fields and the expression policy, by the names that `authentik-setup` gives them with the default slug: `claude-rc-sudo show`, `claude-rc-sudo check` and `claude-rc-sudo validate` (`sudoNames` in `server/src/authentik/settings.ts`). My call: Part C supports only the default slug. If the agent config names another slug, the agent skips Part C and the report says why. It sets only the expression text: `initial_value` of each prompt field and `expression` of the policy. It has no `instantiate: "false"` label.
- A test reads the generated YAML back and compares the three values with `SUDO_EXPRESSIONS` byte for byte.

The authentik host:

- On the owner's deployment, authentik runs on aihub, the same host as the hub. The hub host is a managed node that updates through the same `createServiceUpdater`, so Part C runs there.
- My call: the one-time setup runs on the authentik host. If it runs elsewhere, it prints the token once, and the person copies it into the token file on the authentik host. Part C needs an agent on the authentik host. A host without an agent gets no automatic authentik update.

One-time setup by a person, with an admin token:

- `authentik-setup --sudo --apply` also creates a service account for the updater and a token with the intent "API". The account gets view rights on the two prompt fields, the expression policy, the sudo flow, its stages and its stage and policy bindings. It gets no right on the provider, because the provider holds the client secret.
- The setup writes the token to a file that only root can read, on the authentik host, and prints the settings for the agent config of that host.
- The person adds a bind mount of a root-owned folder, for example `/opt/claude-rc/authentik-blueprints`, to `/blueprints/claude-rc` in the authentik server and worker containers. `docs/authentication.md` gives the lines for Docker Compose.
- Names of these settings in the agent config are left to the builder. They hold the blueprint folder on the host, the authentik URL and the path of the token file. Without them, the agent skips Part C.

In the update, on the authentik host only:

- Download `claude-rc-sudo-blueprint.yaml` and check its sum.
- If the file in the folder has the same sum, log `the authentik blueprint is up to date` and skip the write. Still run the read-back below.
- Otherwise copy the old file to a `.prev` file outside the watched folder, for example under `/var/lib/claude-rc-launcher/`. A `.prev` inside the folder would be applied as a blueprint. Then write the new file to a temporary dot file in the same folder and rename it over `sudo.yaml`, mode `0644`, owner root.
- Read back, for up to 90 seconds, with the view token: the three expression values, compared with the text in the downloaded blueprint (not with `SUDO_EXPRESSIONS` of the running agent, which is the old release), and the read-only safety checks of `sudo.ts` (no extra stage on the flow, no policy on the flow or on a stage binding). New step `applying-authentik`.
- If the values match and the checks pass, log `authentik expressions match the release`.
- If they do not match in time, or a check fails, the update goes on with the agent, and the report marks authentik as `failed` with the reason. The Updates page shows it in the error color. The agent does not put the old file back by itself, because the new file is a verified release file and a mismatch means authentik did not apply it.
- A failed safety check means somebody changed the flow. The message says so clearly.

Which source wins (my call):

- `authentik-setup --sudo --apply` keeps writing the expressions through the API, because the first setup runs before the blueprint folder exists.
- Once the blueprint file is in place, it wins. Authentik applies it again at each hourly discovery, so a hand edit or an older `authentik-setup` is undone without a message. The docs say so. A person who wants other expressions changes the release, not authentik.

Compatibility rule:

- A new set of expressions must work with the hubs, CLIs and helpers of the release before it. A change can improve the display. If a future change needs new expressions to be correct, the hub or the helper refuses requests until the expressions match.

### Documentation

- `docs/updates.md`: the new steps, the helper and authentik entries of the report.
- `docs/authentication.md`: the one-time setup, the mount, the view token, what an update changes in authentik and what still needs `authentik-setup`.
- The sudo approval docs: the new helper rules for standard input and writable paths, and the default working folder `/`.

### Tests

- Go tests for the helper: standard input is `/dev/null`, and the program and folder rules, with links, sticky folders, group-writable folders and folders owned by another user.
- Update tests with the injected machine, as the existing update tests do: no helper installed, helper up to date, helper updated, bad sum, failed `version` with a restore, a node that is not the authentik host, a blueprint match, a mismatch, a failed safety check.
- The generator test that reads the YAML back.
- `scripts/e2e/sudo-authentik.ts`: add a case that moves a changed blueprint file into the folder and waits for the new expression. Run it after each authentik update.

## Left to the builder

- The names of the agent config settings for Part C, and of the token file.
- The exact shape of the new report fields and how the UI shows them, within the existing Updates page.
- Whether the helper fixes share code with the existing path checks in `ElevateInstaller.ts`.
- The time limit of the read-back, if 90 seconds proves wrong in the e2e test.
