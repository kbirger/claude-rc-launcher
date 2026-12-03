# Helper and Authentik Updates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The node update from the UI also installs the sudo helper and brings the authentik sudo objects to the release, and the helper closes standard input and refuses writable paths.

**Architecture:** Part A changes the Go helper in `elevate/` on `feat/sudo-approval` (PR #60). Parts B and C extend `createServiceUpdater` in `server/src/platform/linux/update.ts`: after the clients, it installs the helper of the same release, then, on the authentik host, moves the release blueprint into the folder that authentik watches and reads the result back with a view-only token. CI generates the blueprint and a file of expected values from one TypeScript model.

**Tech Stack:** Go (standard library only) for the helper, TypeScript on Bun 1.4.4 for the agent, the setup and CI scripts, SvelteKit for the web UI, authentik API v3.

**Spec:** `docs/superpowers/specs/2026-12-03-helper-authentik-updates-design.md`

## Global Constraints

- The helper stays standard-library-only Go (`elevate/go.mod`).
- No part of the system holds an authentik token that can write, except the admin token that a person passes to `authentik-setup`.
- An update never changes `/etc/claude-rc/elevate.json` or `/etc/sudoers.d/claude-rc-elevate`.
- The hub never installs a file. It only sends a version to each agent.
- `UpdateReport.status` keeps exactly the values `restarting`, `up-to-date`, `clients-only`, `failed`. New report fields are optional, so a hub and a node of different releases still work together.
- The blueprint has no `blueprints.goauthentik.io/instantiate: "false"` label. The agent replaces it only by a rename of a dot file in the same folder.
- A `.prev` copy of the blueprint never lives in the watched folder.
- Part C supports any slug: per-deployment values come from the blueprint instance context (`public_url`, `slug`, `admin_group`).
- The read-back time limit is 90 seconds.
- Before a task is done: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`, and for Go changes `go -C elevate test ./...` and `go -C elevate vet ./...`. Run the Svelte autofixer on each changed `.svelte` file.
- Write docs in the simple-english style of the repository. Never put a model name in a commit.

## Review Focus

1. A request whose `cwd` is a session folder, made by an older CLI or by hand, must be refused with a message that names the folder and says why. Test in Task 2.
2. A node where `elevate install` never ran must update as before, with no helper step and no error. Test in Task 5.
3. An update to the latest release (`release` undefined) must still check the new helper version without knowing the tag. Test in Task 5.
4. On the authentik host, a missing blueprint folder, an unreadable token file or an authentik that does not answer must give a `failed` authentik entry with the reason, and the agent update must still go on and end within the 90 second limit. Tests in Task 8.
5. A hub of the old release must accept a report with the new `helper` and `authentik` fields, and a new hub must accept a report without them. Test in Task 4.

---

## Part A: helper fixes, on `feat/sudo-approval`

Do Tasks 1 to 3 in a worktree on `feat/sudo-approval`, and push them there for PR #60. Then rebase `feat/helper-authentik-updates` onto it before Task 4.

### Task 1: The helper closes standard input

**Files:**
- Modify: `elevate/run.go` (`startApproved`)
- Test: `elevate/main_test.go` (`TestStartApproved` and the `__print__` printer near line 170)

**Interfaces:**
- Produces: no new names. `startApproved` keeps its signature.

- [ ] **Step 1: Write the failing test.** Extend the `__print__` printer to print `STDIN:<dev>:<ino>` of file descriptor 0 (from `os.Stdin.Stat()` and `syscall.Stat_t`). In `TestStartApproved`'s `check`, start the child with the test's own standard input set to a pipe, and assert that the printed device and inode equal those of `os.Stat("/dev/null")`.
- [ ] **Step 2: Run it.** `go -C elevate test -run TestStartApproved ./...`. Expected: FAIL, the device is the pipe.
- [ ] **Step 3: Implement.** In `startApproved`, before `syscall.Exec`, open `/dev/null` read-only and `syscall.Dup2` it onto descriptor 0. A failure returns `fmt.Errorf("cannot close standard input: %v", err)`.
- [ ] **Step 4: Run it.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `fix(elevate): run the approved command with standard input from /dev/null`

### Task 2: The helper refuses a writable program or folder

**Files:**
- Create: `elevate/paths.go`
- Modify: `elevate/run.go` (`runMode`: call the check after `CheckTicket`, before `UsedStore.Claim`)
- Test: `elevate/paths_test.go`

**Interfaces:**
- Produces:
  - `type fileInfo struct { uid uint32; mode fs.FileMode }`
  - `func rootOnly(path string, lstat func(string) (fileInfo, error)) error`: `path` must be absolute and already free of links. It checks `path` and every parent up to `/`. Each must have uid 0 and no group or other write bit (`mode.Perm()&0o022 == 0`). The sticky bit does not excuse a writable folder. The error text is `<path> can be written by a user other than root (<reason>)`, where the reason is `owner uid <n>`, `group can write` or `others can write`.
  - `func checkRequestPaths(req Request) error`: resolves `req.Argv[0]` and `req.Cwd` with `filepath.EvalSymlinks`, then calls `rootOnly` with the real `os.Lstat`. Errors are prefixed `program: ` and `folder: `.

- [ ] **Step 1: Write the failing tests** in `paths_test.go` with a fake `lstat` map:
  - `TestRootOnlyAcceptsRootPath`: `/usr/bin/env` with `/`, `/usr`, `/usr/bin` all uid 0 mode 0755 → `nil`.
  - `TestRootOnlyRefusesUserFolder`: `/home/u/bin/x` where `/home/u` has uid 1000 → error containing `/home/u` and `owner uid 1000`.
  - `TestRootOnlyRefusesGroupWritable`: a parent with mode 0775 → `group can write`.
  - `TestRootOnlyRefusesSticky`: `/tmp` with mode `fs.ModeSticky|0o777` → `others can write`.
  - `TestRootOnlyRefusesRelative`: `x/y` → error.
  - `TestCheckRequestPathsResolvesLinks`: a real temp folder owned by the test user, a link to it from another temp path; the error names the real folder, not the link.
  - `TestCheckRequestPathsSessionFolder`: `Cwd` set to a temp folder of the test user → error starting with `folder: `.
- [ ] **Step 2: Run them.** `go -C elevate test -run 'RootOnly|CheckRequestPaths' ./...`. Expected: FAIL, undefined names.
- [ ] **Step 3: Implement** `elevate/paths.go`, and in `runMode` call `checkRequestPaths(req)` after `CheckTicket` and before `Claim`, returning `fail(stderr, "%v", err)`. The audit line stays after the claim.
- [ ] **Step 4: Run** `go -C elevate test ./...` and `go -C elevate vet ./...`. Expected: PASS. `TestStartApproved` is not affected, because it calls `startApproved` directly.
- [ ] **Step 5: Commit.** `fix(elevate): refuse a program or folder that a user other than root can write`

### Task 3: Requests use `/` as the folder, and the docs say so

**Files:**
- Modify: `elevate/main.go` (`requestMode`, near line 126: `Cwd: "/"` in place of `os.Getwd()`)
- Modify: `server/src/sudo/node/skill.ts` (the instructions that sessions read)
- Modify: the sudo approval section of `docs/authentication.md`
- Modify: `scripts/e2e/sudo-authentik.ts`, if a case depends on the session folder
- Test: `elevate/main_test.go`

- [ ] **Step 1: Write the failing test** `TestRequestModeUsesRoot`: run `requestMode` from a temp folder, decode the printed request, assert `req.Cwd == "/"`.
- [ ] **Step 2: Run it.** Expected: FAIL, the cwd is the temp folder.
- [ ] **Step 3: Implement.** Set `Cwd: "/"`. Remove the `os.Getwd` call.
- [ ] **Step 4: Update the texts.** In `skill.ts` and the docs, say: the command runs in `/` with standard input from `/dev/null`; name every file with an absolute path; use a flag such as `-y` for a question; a program or folder that a user other than root can write is refused. Update any `skill.ts` test that pins the text.
- [ ] **Step 5: Run** `go -C elevate test ./...` and `bun run test`. Expected: PASS.
- [ ] **Step 6: Commit and push** to `feat/sudo-approval`. `fix(sudo): requests run in / and the skill says how to name files`

---

## Part B and C, on `feat/helper-authentik-updates`

### Task 4: Report fields, steps and the warning in the UI

**Files:**
- Modify: `server/src/updates/updater.ts` (types), `server/src/updates/index.ts` (export)
- Modify: `server/src/hosts/nodewatcher.ts` (`STEPS`)
- Modify: `server/src/updates/tracker.ts`, `server/src/updates/UpdateRecord.ts`
- Modify: `web/src/lib/features/updates/UpdateBanner.svelte`, `updatebanner.ts` and the web copy of the entry type (find it with `grep -rn "rolled back" web/src`)
- Test: `server/test/updates/tracker.test.ts`, `server/test/updates/UpdateRecord.test.ts`, `server/test/hosts/` forward test that checks report statuses, `web/src/lib/features/updates/updatebanner.test.ts`

**Interfaces:**
- Produces:
  - `export interface ComponentResult { status: "updated" | "up-to-date" | "skipped" | "failed"; from?: string; to?: string; detail?: string; error?: string }`
  - `UpdateReport` gains `helper?: ComponentResult` and `authentik?: ComponentResult`.
  - `StepName` gains `"installing-helper"` and `"applying-authentik"`.
  - `UpdateEntry` gains `warning?: string`. `tracker.finish` sets `warning` to `authentik: <error>` when `report.authentik?.status === "failed"`, whatever the top-level status.

- [ ] **Step 1: Write the failing tests.**
  - tracker: a `restarting` report with `authentik: { status: "failed", error: "x" }` settles with `warning: "authentik: x"`; a report without `authentik` has no `warning`.
  - UpdateRecord: an entry with `warning` survives a save and a load; an old file without it loads.
  - forward or nodewatcher: a report with unknown extra fields and a report without `helper` both pass; the two new step names pass.
  - web: a finished entry with `warning` shows the text in the error color, next to the update line.
- [ ] **Step 2: Run** `bun run test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the types, the `STEPS` entries, the tracker and record changes, and the banner line. Use the same error color class as the `failed` line in `UpdateBanner.svelte`.
- [ ] **Step 4: Run** the full check list from Global Constraints and the Svelte autofixer. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(updates): report fields for the helper and authentik, and a warning on the entry`

### Task 5: The node update installs the helper

**Files:**
- Create: `server/src/platform/linux/helperupdate.ts`
- Modify: `server/src/platform/linux/update.ts` (`createServiceUpdater`)
- Modify: `server/src/sudo/index.ts` (export `ELEVATE_HELPER_PATH` if it is not exported there)
- Test: `server/test/platform/linux/helperupdate.test.ts`, `server/test/platform/linux/update.test.ts`

**Interfaces:**
- Consumes: `ComponentResult` (Task 4), `ELEVATE_HELPER_PATH = "/usr/local/libexec/claude-rc-elevate"`, `downloadAsset`, `installWithBackup`, `restorePrevious`, `sha256`, `parseVersion`.
- Produces:
  - `export async function fetchHelper(env: UpdateEnv, cpu: "x64" | "arm64", release: string | undefined): Promise<Uint8Array | undefined>`: `undefined` when `env.exists(ELEVATE_HELPER_PATH)` is false. Otherwise it downloads `claude-rc-elevate-linux-<cpu>` and throws `ReleaseError` on a bad sum.
  - `export function installHelper(env: UpdateEnv, binary: Uint8Array, release: string | undefined, log: (line: string) => void): ComponentResult`: `up-to-date` when the sums match. Otherwise it calls `installWithBackup`, runs `<helper> version`, and needs exit 0 with a line that `parseVersion` accepts. When `release` is set, the line must equal `release` without its leading `v`. On a bad answer it calls `restorePrevious` and returns `failed`.

- [ ] **Step 1: Write the failing tests** in `helperupdate.test.ts` with the fake env that `update.test.ts` uses:
  - no helper installed → `fetchHelper` returns `undefined` and downloads nothing;
  - same sum → `up-to-date`, no write;
  - new helper answers `0.40.0` for release `v0.40.0` → `updated`, `from` and `to` set, `.prev` kept;
  - new helper answers `0.39.0` for `v0.40.0` → `failed`, `.prev` moved back;
  - release `undefined`, helper answers a valid version → `updated`;
  - bad sum → `ReleaseError`.
- [ ] **Step 2: Write the failing tests** in `update.test.ts`:
  - helper updated, service unchanged → report `clients-only` with `helper.status === "updated"`;
  - helper fails → report `failed`, the service binary untouched, the clients still installed;
  - the step `installing-helper` comes after `installing-client` and before `installing`.
- [ ] **Step 3: Run** `bun test server/test/platform/linux`. Expected: FAIL.
- [ ] **Step 4: Implement** `helperupdate.ts`, then in `createServiceUpdater` download the helper right after the service, and install it after the clients, with step `installing-helper`. A failure returns `failed(...)` before the service step. Put the helper result in `report.helper`. Keep `server/src/platform/windows/update.ts` unchanged.
- [ ] **Step 5: Run** the full check list. Expected: PASS.
- [ ] **Step 6: Commit.** `feat(update): install the sudo helper of the same release`

### Task 6: The release blueprint and its expected values

**Files:**
- Create: `scripts/authentik/blueprint-model.ts` (the one model), `scripts/authentik/gen-blueprint.ts` (writes both files)
- Modify: `scripts/ci/compile-binaries.sh` (run the generator into `dist/` before the `sha256sum` line)
- Test: `server/test/authentik/blueprint.test.ts`

**Interfaces:**
- Produces:
  - Release files `claude-rc-sudo-blueprint.yaml` and `claude-rc-sudo-blueprint.expect.json`, both in `SHA256SUMS`.
  - `expect.json` shape: `{ "version": 1, "objects": [ { "path": "/api/v3/...", "key": "name", "value": "{slug} show", "fields": { "<field>": <value> } } ] }`. `{slug}` and `{admin_group}` are filled from the instance context. Only fields that the view token can read are listed, so no provider entry.
  - `export function blueprintYaml(): string` and `export function expectJson(): string`.

- [ ] **Step 1: Write the failing tests:**
  - `Bun.YAML.parse(blueprintYaml())` succeeds. Bun drops the custom tags and keeps their values, which is enough for these checks.
  - The parsed entries hold the three expressions equal to `SUDO_EXPRESSIONS.show`, `.check`, `.validate` byte for byte.
  - The YAML has no `instantiate` label.
  - Each object in `expectJson()` matches the object that `sudo.ts` creates for the same name (use the fake authentik in `server/test/authentik/fake.ts`: run `ensureSudo` and compare the stored fields).
  - The generator refuses an expression with a carriage return, untrimmed text or a trailing space.
- [ ] **Step 2: Run** `bun test server/test/authentik/blueprint.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Port the final YAML of `/root/ideas/sudo-approval-build/blueprint-spike.md` (section "The working blueprint") into the model. Drop the `instantiate` label. Keep the `public_url` `!If` guard, the `!Context` defaults `claude-rc-sudo` and `ak-clauderc-admins`, and the signing key entry with `state: created`. Write expressions as `|-` literal blocks.
- [ ] **Step 4: Run** the generator by hand into a temp folder and the tests. Expected: two files, tests PASS.
- [ ] **Step 5: Commit.** `feat(release): publish the sudo blueprint and its expected values`

### Task 7: `authentik-setup` creates the blueprint instance and the view token

**Files:**
- Create: `server/src/authentik/updater.ts`
- Create: `server/src/authentik/sudochecks.ts` (read-only checks moved out of `sudo.ts`)
- Modify: `server/src/authentik/sudo.ts`, `server/src/authentik/setup.ts`, `server/src/authentik/main.ts`, `server/src/authentik/settings.ts`
- Test: `server/test/authentik/updater.test.ts`, `server/test/authentik/sudo.test.ts`, extend `server/test/authentik/fake.ts`

**Interfaces:**
- Produces:
  - `export async function sudoStructureProblems(ctx: Ctx, names: ReturnType<typeof sudoNames>): Promise<string[]>`: only reads. Empty when the flow holds exactly the passkey stage at order 10 and the prompt stage at order 20, and the flow, its bindings and the application carry no other policy or binding than those that `sudo.ts` creates. `ensureSudo` uses it for its checks.
  - `export async function ensureUpdaterAccess(ctx: Ctx, settings: Settings, publicUrl: string): Promise<{ token?: string; instance?: string }>`: creates or finds the blueprint instance named `claude-rc sudo` with path `claude-rc/sudo.yaml` and context `{ public_url, slug, admin_group }`; the service account `<slug>-updater`; a role with view permissions on each object of `expect.json`, on the flow stage bindings and on the instance, and none on the provider; and a token with intent `api` and no expiry. It returns the key only when it created the token.
  - New setting `UPDATER_TOKEN_FILE` (`--updater-token-file`). When given, the setup writes the token there with mode 0600. Otherwise it prints it once.
  - `main.ts` prints the agent settings of Task 8 for the authentik host.

- [ ] **Step 1: Write the failing tests** with the fake: a first run creates the instance, the account, the role, the permissions and the token; a second run changes nothing and returns no token; no permission names the provider; the instance context holds the three values; `sudoStructureProblems` reports an extra stage, a changed order and a policy on a binding.
- [ ] **Step 2: Run** `bun test server/test/authentik`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `/api/v3/managed/blueprints/`, `/api/v3/core/users/service_account/`, `/api/v3/core/tokens/` (then `view_key`), and `/api/v3/rbac/roles/` with object permission assignment. The permission names and calls of `/root/ideas/sudo-approval-build/expression-rights-spike.md` show what works on authentik 2026.8.4. A token that the service account gets by default is an app password and does not work for the API, so always create the `api` token.
- [ ] **Step 4: Run** the full check list. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(authentik): the setup makes the blueprint instance and a view token for the updater`

### Task 8: The agent applies the blueprint and reads it back

**Files:**
- Create: `server/src/platform/linux/authentikupdate.ts`
- Modify: `server/src/config/parse.ts` (new table), `server/src/platform/linux/update.ts`, `server/src/platform/linux/updateenv.ts` (pass the settings)
- Test: `server/test/platform/linux/authentikupdate.test.ts`, `server/test/platform/linux/update.test.ts`, the config parse tests

**Interfaces:**
- Consumes: `ComponentResult` (Task 4), the release files of Task 6, `sudoStructureProblems` and `makeCtx` (Task 7, with `apply: false`).
- Produces:
  - Config table `[authentik_blueprint]` with `folder` (required, absolute), `url` (required) and `token_file` (required, a secret file). Allowed in hub and node mode. Type `AuthentikBlueprintSettings { folder: string; url: string; token: string }` on the config.
  - `export const BLUEPRINT_FILE = "sudo.yaml"` and `export const BLUEPRINT_PREV = "/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev"`.
  - `export async function applyBlueprint(io: BlueprintIo, settings: AuthentikBlueprintSettings, yaml: Uint8Array, expect: ExpectFile, log: (line: string) => void, limitMs = 90_000): Promise<ComponentResult>`. `BlueprintIo` holds `readFile`, `writeFile`, `rename`, `exists`, `mkdirp`, `fetch`, `sleep` and `now`, so tests run without a disk or a network.
  - Behavior: same sum as the file in the folder → no write. Otherwise copy the old file to `BLUEPRINT_PREV`, write `.sudo.yaml.<random>` in the folder with mode 0644, rename it to `sudo.yaml`. Then poll every 3 seconds until all three parts pass or the limit ends: the instance `claude-rc sudo` has status `successful` and a `last_applied_hash` that matches the new file; each field of `expect.json`, with `{slug}` and `{admin_group}` from the instance context, equals authentik; `sudoStructureProblems` is empty. The result is `updated` or `up-to-date` when all pass. Otherwise it is `failed`, with the field that differs or the problem, and the text `run authentik-setup --sudo --apply to repair it`. A failed structure check says that somebody changed the flow.

- [ ] **Step 1: Write the failing tests:**
  - first write: dot file, then rename, `.prev` outside the folder, mode 0644;
  - same sum: no write, read-back still runs;
  - the instance status turns `successful` on the third poll → `updated`;
  - a field differs → `failed` naming the field and the repair command;
  - an extra stage → `failed` saying that the flow changed;
  - authentik never answers → `failed` after the limit (use the fake clock, limit 90 s);
  - folder missing, token file unreadable → `failed` with the reason, nothing written;
  - config: the table parses, a relative `folder` is a problem.
- [ ] **Step 2: Write the failing tests** in `update.test.ts`: with the settings, the order is clients, helper, `applying-authentik`, service; an authentik failure leaves the top-level status as it would be without it and fills `report.authentik`; without the settings there is no authentik step and no download of the blueprint files.
- [ ] **Step 3: Run** `bun test server/test/platform/linux server/test/config`. Expected: FAIL.
- [ ] **Step 4: Implement.** Download both blueprint files with `downloadAsset` right after the helper. Find the last applied hash format of authentik in the e2e run (Task 9) and pin it in a constant with a comment.
- [ ] **Step 5: Run** the full check list. Expected: PASS.
- [ ] **Step 6: Commit.** `feat(update): apply the authentik blueprint on the authentik host and read it back`

### Task 9: Docs and the end-to-end script

**Files:**
- Modify: `docs/updates.md` (steps `installing-helper` and `applying-authentik`, the helper and authentik results, the warning, the first release that needs one extra update)
- Modify: `docs/authentication.md` (one-time setup, the bind mount for the server and worker containers, the `[authentik_blueprint]` table, that the release is the source of the sudo objects, that a hand edit stays until it is repaired, the repair command, that a new `public_url` needs the setup again)
- Modify: `docs/configuration.md` (the new table)
- Modify: `scripts/e2e/sudo-authentik.ts`

- [ ] **Step 1: Add the e2e cases:** set up with the blueprint instance; move a blueprint with a changed `show` expression into the folder and wait for the new value; run the existing approval cases against the objects that the blueprint applied; change a stage order by hand and assert that `applyBlueprint` reports it.
- [ ] **Step 2: Run** the e2e script against the authentik harness. Expected: all cases pass. Record the `last_applied_hash` format and update the constant from Task 8 if needed.
- [ ] **Step 3: Write the docs.**
- [ ] **Step 4: Run** the full check list. Expected: PASS.
- [ ] **Step 5: Commit.** `docs: helper and authentik updates`
