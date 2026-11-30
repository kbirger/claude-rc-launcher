# Platform Folders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put all Linux code and all Windows code of the backend in two sibling folders, `server/src/platform/linux/` and `server/src/platform/windows/`. Each entry point picks one folder, and no other code knows which one runs.

**Architecture:**

- Features keep the interfaces. Examples are `Instances`, `BackgroundPlatform`, `GrantPlatform` and `NodeSshFactory`.
- A platform folder works like a driver: it implements those interfaces. It imports a feature only through the feature's `index.ts`.
- A new `PlatformDriver` interface bundles the pieces that a node needs. `index.ts` builds the Linux driver and `index.win.ts` builds the Windows driver. `startNode` and `startHub` take the driver and have no platform defaults.
- A test walks the value imports of each entry point. The walk from `index.ts` must not reach `platform/windows/`. The walk from `index.win.ts` must not reach `platform/linux/`.

**Tech Stack:** Bun, TypeScript, `bun test`, ESLint flat configuration with the `server-layout` plugin in `scripts/eslint/serverlayout.js`.

**Spec:** No separate spec. The design comes from the chat review on 2026-11-30, after PR #39 (`docs/superpowers/plans/2026-11-30-platform-seams.md`) was merged as `48ef53e`. The decisions are in "Design decisions". The owner asked for symmetry: the Windows and Linux files are siblings, and Windows is not a special case. The owner also asked for a `platform/linux/` and a `platform/windows/` folder, in the style of a driver.

## Base

The main checkout `/root/git/claude-rc-launcher`, where Serena is bound. Branch `refactor/platform-folders` was made from `origin/main` at `48ef53e` and has no upstream yet. The first push uses `git push -u origin refactor/platform-folders`, and only after the owner says yes.

## Facts measured at the base

The Windows binary contains Linux code today. `grep -c -a` on the built `dist/claude-rc-launcher-win-x64.exe` finds `systemd-run` 2 times and `loginctl` once.

A walk of value imports from `index.win.ts` reaches these Linux files. This is the starting `LINUX_DEBT` list of Task 1:

```
instances/InstanceService.ts   instances/daemonunit.ts   instances/owner.ts   instances/trust.ts   instances/unit.ts
sessions/background/LinuxBackground.ts   sessions/background/linux.ts
ssh/node/LinuxGrantPlatform.ts   ssh/node/LinuxSshdMachine.ts   ssh/node/SshControl.ts   ssh/node/sshdcommand.ts   ssh/node/wiring.ts
updates/installs.ts   updates/realupdate.ts   updates/serviceupdate.ts
```

The edges that carry them:

- `nodemain.ts` takes Linux defaults: `InstanceService`, `createNodeSsh`, `LinuxBackground`, `realUpdateEnv` and `createServiceUpdater`.
- `index.win.ts` imports `bunRunner` from `instances/InstanceService.ts`.
- `ssh/api/local.ts` calls `createNodeSsh` from `ssh/node/wiring.ts`.
- `ssh/api/node.ts` builds `new SshdDropin(new LinuxSshdMachine())` as a default.
- `sessions/index.ts` exports `LinuxBackground`.
- `updates/index.ts` exports `realUpdateEnv`.
- `instances/cloner.ts` checks `instanceof InstanceService`.

## Design decisions

1. Layout. The target layout is below. Moves use `git mv` so that history follows the files. Class names keep their platform prefix, so that a stack trace names the platform.

   ```
   server/src/platform/
     driver.ts                 PlatformDriver (types only). The composition root imports it.
     linux/
       index.ts                linuxDriver(), plus what index.ts needs
       LinuxInstances.ts       was instances/InstanceService.ts (class InstanceService -> LinuxInstances)
       unit.ts, daemonunit.ts  the systemd unit text, was instances/unit.ts and daemonunit.ts
       owner.ts                was instances/owner.ts
       trust.ts                fileTrust and isTrustedIn, was instances/trust.ts
       users.ts                passwdDirectory, from shared/users.ts
       update.ts               the systemd updater, from updates/serviceupdate.ts
       updateenv.ts            realUpdateEnv and the registry checks, from updates/realupdate.ts
       installs.ts             was updates/installs.ts
       LinuxBackground.ts      was sessions/background/LinuxBackground.ts
       background.ts           was sessions/background/linux.ts
       ssh.ts                  createLinuxSsh, was ssh/node/wiring.ts (createNodeSsh)
       LinuxGrantPlatform.ts   was ssh/node/LinuxGrantPlatform.ts
       LinuxSshdMachine.ts     was ssh/node/LinuxSshdMachine.ts
       LinuxSshControl.ts      was ssh/node/SshControl.ts (class SshControl -> LinuxSshControl)
       sshdcommand.ts          was ssh/node/sshdcommand.ts, plus the sshd-dropin block of index.ts
       config.ts               LINUX_CONFIG_DEFAULTS, from config/parse.ts
     windows/
       index.ts                windowsDriver(), plus what index.win.ts needs
       (every file of win/, names unchanged)
       ssh.ts                  createWindowsSsh, was ssh/node/winwiring.ts
       WindowsGrantPlatform.ts was ssh/node/WindowsGrantPlatform.ts
   ```

2. Import rules. These replace Exception 1 and the `win/` paragraph of `server/CLAUDE.md`:
   - (i) Only `index.ts` imports `platform/linux/`, and only through `platform/linux/index.ts`. Only `index.win.ts` imports `platform/windows/`, and only through `platform/windows/index.ts`. Type imports count too. Tests are exempt.
   - (j) `platform/linux/` never imports `platform/windows/`, and `platform/windows/` never imports `platform/linux/`.
   - (k) A platform folder imports a feature only through the feature's `index.ts`. It can import `shared/` files and `platform/driver.ts`.
   - The composition root files `nodemain.ts`, `hubmain.ts` and `app.ts` import only `platform/driver.ts`, and only as types.

3. The driver. `platform/driver.ts` holds this interface:

   ```ts
   export interface PlatformDriver {
     /** The instance backend: systemd units on Linux, managed processes on Windows. */
     instances: Instances;
     /** Builds the one updater of the process. startNode and startHub call it exactly once. */
     updater(hooks: UpdateHooks): Updater;
     clientVersions: ClientVersionsLookup;
     /** Missing: background sessions answer 501, for example on macOS. */
     backgroundPlatform?: BackgroundPlatform;
     ssh: NodeSshFactory;
     /** The owner of folders made through the UI. Missing or undefined: the service's own user. */
     dirOwner(): Promise<DirOwner | undefined>;
     /** Missing: the node cannot run commands as an instance user, so it has no cloner. */
     identityFor?: IdentityFor;
     /** The state of the Windows service definition. Missing on Linux. */
     definition?(): DefinitionStatus | undefined;
   }
   ```

   `Updater` moves from `app.ts` to `updates/updater.ts`. `DefinitionStatus` moves from `win/definition.ts` to `updates/definition.ts`. `startNode(cfg, { driver, events?, limits?, sshDir?, deploySkill? })` and `startHub(cfg, { driver, ... })` take the driver. `NodeDeps` loses `instances`, `update`, `clientVersions`, `definition`, `backgroundPlatform` and `ssh`. `HubDeps` loses `instances` and `update`.

4. Configuration defaults. `parseConfig` and `loadConfigFile` take `defaults` as a required option. Linux is no longer the default. `HUB_STATE_DIR` stays in `config/parse.ts`, because only a hub uses it.

5. The managed SSH routes. `sshManagedApi` gets `runAs`, `sshdReads` and `hostKeyFile` from its caller and has no defaults. The Linux wiring passes what the defaults give today. The Windows wiring passes `runAs: defaultRunAs(undefined)`, `sshdReads: async () => "skipped"` and the host key file of `HostPlatform.current()`. This is what a Windows node gets today, because the node is not root there.

6. The user switch (`setpriv`). This is Task 10. It runs only after the owner says yes, because it touches 12 call sites in sessions, instances and SSH. `Identity` gets an optional `wrap(cmd: string, args: string[]): { cmd: string; args: string[] }`. The Linux code that builds an identity with `uid` and `gid` sets `wrap` to a `setpriv` call. `asUser` calls `wrap` and never names `setpriv`. If an identity has `uid` and `gid` but no `wrap`, `asUser` throws `the node has no user switch`. This fails closed.

7. Out of scope. These stay as they are:
   - `process.getuid?.()` and `chown` calls in sessions, instances and `shared/safefile.ts`. They are POSIX calls that do nothing on Windows. They are not a split between Linux and Windows code.
   - `shared/HostPlatform.ts` and `shared/PathRules.ts`. They are tables of facts and stay in `shared/`.
   - `ssh/node/files.ts` and `ssh/node/SshdDropin.ts`. Shared SSH code imports them on both platforms.
   - `app.ts` holds hub and node routes, so the Windows binary contains hub code. That is a split between hub and node, not between operating systems.
   - `cli/`.
   - The `windows` system type of SSH targets. It describes a remote machine.

## Global Constraints

- Behavior does not change. The existing tests keep their assertions. A test moves with its source file to the same path under `server/test/`. A test that only tests a deleted default is deleted, and the commit message names it.
- Layout rules from `server/CLAUDE.md`:
  - A file with one main class has the PascalCase name of the class. A file with no class has a lowercase name.
  - `shared/` imports nothing outside `shared/`.
  - A feature imports another feature only through its `index.ts`.
  - Tests mirror the source path and add `.test.ts`. A test that needs Windows ends in `.win.test.ts`.
- Use `git mv` for each moved file, then edit it in the same commit.
- Every test of Windows code stays in the `test:win` script in `package.json`. A moved test gets its new path there.
- Error messages and log lines keep their exact text.
- If a task makes a comment false, the task fixes the comment. Known comments:
  - the header of `index.win.ts`
  - the exceptions in `eslint.config.js`
  - the platform paragraphs of `server/CLAUDE.md`
  - the header of `scripts/ci/binary-markers.ts`
  - the header of `server/test/platform-boundary.test.ts`
- Tests use temporary folders only. A test never touches the real ProgramData, home, `/etc`, `/run` or `.ssh`.
- Documentation and comments use plain English: no contractions, no semicolons, no em-dashes.
- Commit messages are conventional (`refactor(server): ...`) and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage files by name. Never stage `.claude/`.
- Every task ends green on these commands, run from the repository root with `export PATH=$HOME/.bun/bin:$PATH`:
  - `bun run typecheck`
  - `bun run lint:source`
  - `bun test server`
  - `bun run test:win`
  - `bun run build:win`
- Never push, merge or publish without the owner's yes.

## Review Focus

1. A Windows node and managed SSH targets. The `sshd` check answers `skipped`. A `powershell` script runs. An `sh` script is refused with 501 `the node has no user switch`. Task 4 pins this with tests on the Windows wiring.
2. One updater per process. `startNode` and `startHub` call `driver.updater` exactly once. A second updater loses the lock that refuses two updates at the same time. Task 3 pins this.
3. A developer on macOS runs `bun run dev`. `linuxDriver` on a host without procfs has no `backgroundPlatform`, so background routes answer 501 as today. Task 3 pins this through the `host` parameter.
4. `claude-rc-launcher sshd-dropin` on Linux behaves as before, and on another platform it still refuses. Task 4 keeps the existing `sshdcommand` tests and adds one for the entry function.
5. The user switch fails closed. An identity with `uid` and `gid` but no `wrap` never runs a command as the node's own user. Task 10 pins this.

---

### Task 1: Symmetric boundary test and the platform import rules

**Files:**
- Modify: `server/test/platform-boundary.test.ts`
- Modify: `scripts/eslint/serverlayout.js`, `eslint.config.js`
- Modify: `server/test/eslint-layout.test.ts`

**Interfaces:**
- Produces: `LINUX_DEBT: readonly string[]` in `platform-boundary.test.ts`. Each later task removes the entries it cuts. Task 9 deletes the list.
- Produces: the lint message ids `platformEntry` (rule i) and `platformCross` (rule j) in the `imports` rule.

- [ ] **Step 1: Write the failing tests** in `platform-boundary.test.ts`:
  - `test("index.win.ts reaches no file under platform/linux/")`: expect the chains of the walk from `index.win.ts` that end in `platform/linux/` to equal `[]`.
  - `test("index.win.ts still reaches exactly the listed Linux debt")`: expect the reached files that are in `LINUX_DEBT` to equal `LINUX_DEBT` sorted. Use the 15 files from "Facts measured at the base".
  - Keep the existing tests for `index.ts`.
- [ ] **Step 2: Write the failing lint tests** in `eslint-layout.test.ts`, in the style of the existing cases:
  - `server/src/nodemain.ts` importing `./platform/linux` reports `platformEntry`.
  - `server/src/index.ts` importing `./platform/linux/ssh` reports `platformEntry`.
  - `server/src/index.ts` importing `./platform/linux` reports nothing.
  - `server/src/index.win.ts` importing `./platform/windows` reports nothing.
  - `server/src/nodemain.ts` with `import type { PlatformDriver } from "./platform/driver"` reports nothing.
  - `server/src/sessions/x.ts` importing `../platform/driver` reports `platformEntry`.
  - `server/src/platform/linux/a.ts` importing `../windows/b` reports `platformCross`.
- [ ] **Step 3: Run and see both files fail**
  - Run: `bun test server/test/platform-boundary.test.ts server/test/eslint-layout.test.ts`
  - Expected: the lint cases FAIL. The `platform/linux/` walk test passes already, because the folder does not exist yet.
- [ ] **Step 4: Implement rules (i) and (j)** in `importProblems` of `serverlayout.js`:
  - A target under `platform/linux` or `platform/windows` is allowed only from the matching entry point, and only as the folder's `index`.
  - `platform/driver` is allowed from the composition root and from `platform/`.
  - A file in one OS folder that imports the other OS folder reports `platformCross`.
  - Composition root files are no longer exempt from (i). Add the two message texts and a comment line for (i) and (j) to the rule list at the top of `eslint.config.js`.
- [ ] **Step 5: Run the tests and the lint**
  - Run: `bun test server/test/platform-boundary.test.ts server/test/eslint-layout.test.ts && bun run lint:source`
  - Expected: PASS.
- [ ] **Step 6: Commit** with the message `test(server): check that the Windows entry point reaches no Linux platform code`.

### Task 2: Move `win/` to `platform/windows/`

**Files:**
- Move: every file of `server/src/win/` to `server/src/platform/windows/`. Move every test in `server/test/win/` to `server/test/platform/windows/`.
- Move: `server/src/ssh/node/winwiring.ts` to `server/src/platform/windows/ssh.ts`. Move `server/src/ssh/node/WindowsGrantPlatform.ts` to `server/src/platform/windows/WindowsGrantPlatform.ts`. Their tests move to the same paths: `winwiring.win.test.ts` becomes `ssh.win.test.ts`.
- Create: `server/src/platform/windows/index.ts`
- Modify: `server/src/ssh/node/types.ts`, `server/src/ssh/node/wiring.ts`, `server/src/ssh/index.ts`, `server/src/index.win.ts`, `server/src/nodemain.ts`, `server/src/hubmain.ts`, `server/src/ssh/api/local.ts`, `server/src/app.ts`. These are all the files that import types from `wiring.ts` at the base.
- Create: `server/src/updates/definition.ts`
- Modify: `eslint.config.js`, `scripts/eslint/serverlayout.js`, `server/test/platform-boundary.test.ts`, `scripts/ci/binary-markers.ts`, `package.json` (`test:win`), `server/CLAUDE.md`

**Interfaces:**
- Produces: `NodeSsh`, `NodeSshOptions` and `NodeSshFactory` move from `ssh/node/wiring.ts` to `ssh/node/types.ts`, and `ssh/index.ts` exports them as types.
- Produces: `ssh/index.ts` also exports the values and types that `platform/windows/` needs: `SSH_SKILL`, `ensureSkill`, `SkillUser`, `SshBroker`, `syncingInstances`, `SshNodeOptions` and `GrantPlatform`, plus what `WindowsGrantPlatform.ts` imports today.
- Produces: `DefinitionStatus` in `updates/definition.ts`, exported as a type from `updates/index.ts`.
- Produces: `platform/windows/index.ts` re-exports every name that `index.win.ts` imports from `win/` and `winwiring.ts` today.

- [ ] **Step 1: Make the guard name the new folder.** In `platform-boundary.test.ts`, `isWindowsFile(file)` becomes `file.startsWith("platform/windows/")`. Update the header comment. The test `reaches the node entry and the Linux SSH wiring from index.ts` names the old paths of `win/pipe` and `winwiring`. Point it at `platform/windows/pipe.ts` and `platform/windows/ssh.ts`. Task 4 points its `wiring` path at `platform/linux/ssh.ts`.
  - Run: `bun test server/test/platform-boundary.test.ts`
  - Expected: PASS. Nothing is under `platform/windows/` yet, so this step proves nothing. The real check is Step 5.
- [ ] **Step 2: Move the files** with `git mv`. Fix the imports:
  - `platform/windows/` imports features only through `index.ts` (rule k).
  - `index.win.ts` imports only `./platform/windows` (rule i).
  - `bunRunner` comes from `shared/runner.ts`.
- [ ] **Step 3: Remove the ssh and `win/` cycle.**
  - Remove `"win"` from `OPEN_FOLDERS`.
  - Delete Exception 1 and the `win/**` override in `eslint.config.js`. The `process.platform` and path family allow-lists name `server/src/platform/**` instead of `server/src/win/**`.
  - Rewrite the `win/` paragraph of `server/CLAUDE.md` as the rules (i), (j) and (k), and name `platform/linux/` and `platform/windows/` as driver folders.
- [ ] **Step 4: Update the paths everywhere.** Change these to `platform/windows`:
  - the `test:win` list
  - the comments in `binary-markers.ts`, which name `server/src/win/clients.ts` and `pipe.ts`
  - the header of `index.win.ts`
- [ ] **Step 5: Run the checks**
  - Run: `bun run typecheck && bun run lint:source && bun test server && bun run test:win && bun run build && bun run build:win && bun scripts/ci/binary-markers.ts absent dist/claude-rc-launcher && bun scripts/ci/binary-markers.ts present dist/claude-rc-launcher-win-x64.exe`
  - Expected: all PASS.
  - Run: `rg -n "src/win/|test/win/|ssh/node/winwiring|ssh/node/WindowsGrantPlatform" --glob '!docs/superpowers/**' .`
  - Expected: no match. The search covers `docs/`, `scripts/`, `.github/`, `.serena/` and `deploy/`. The plans in `docs/superpowers/` are history and keep their paths.
- [ ] **Step 6: Commit** with the message `refactor(server): move the Windows code to platform/windows`. The body lists the moved tests.

### Task 3: The platform driver

**Files:**
- Create: `server/src/platform/driver.ts`, `server/src/platform/linux/index.ts`, `server/src/updates/updater.ts`
- Create: `server/test/platform/linux/index.test.ts`, `server/test/testdriver.ts`. There is no unit test for `windowsDriver`. It calls Windows APIs through `bun:ffi`, so it cannot run under `bun test server` on Linux. `index.win.ts`, `build:win` and the Windows CI run cover it.
- Modify: `server/src/nodemain.ts`, `server/src/hubmain.ts`, `server/src/app.ts`, `server/src/index.ts`, `server/src/index.win.ts`, `server/src/platform/windows/index.ts`
- Modify: `server/src/ssh/api/local.ts`, `server/src/instances/cloner.ts`
- Modify: every test that calls `startNode` or `startHub`: `e2e.test.ts`, `hosts/api/forward.test.ts`, `hosts/api/admin.test.ts`, `app.cli.test.ts`, `ssh/e2e.test.ts` and `ssh/api/local.test.ts`
- Modify: `eslint.config.js`

**Interfaces:**
- Produces: `PlatformDriver` as in design decision 3.
- Produces: `Updater` in `updates/updater.ts`, exported as a type from `updates/index.ts`.
- Produces: `linuxDriver(cfg: Config, host: HostPlatform = HostPlatform.current()): PlatformDriver`. It builds one `realUpdateEnv(cfg)` and uses it for both `updater` and `clientVersions`. `identityFor` is `(user) => instances.identityFor(user)`.
- Produces: `windowsDriver(cfg: Config, options: { exitForUpdate(): void }): PlatformDriver & { instances: WinInstances }`. It holds the code that `index.win.ts` has today from `planSessions` to `new WinBackground`. `index.win.ts` keeps the exit code, the shutdown, `restore()` and `confirmPendingUpdate`.
- Produces: `serviceCloner(cfg: Config, identityFor: IdentityFor | undefined, dirOwner?: DirOwner)`. With `undefined` it returns `undefined`, and the `instanceof InstanceService` check is gone.
- Produces: `createLocalSsh(options: LocalSshOptions & { nodeSsh: NodeSshFactory })`. `local.ts` no longer imports `wiring.ts`.
- Produces in `server/test/testdriver.ts`: `testDriver(cfg: Config, overrides: Partial<PlatformDriver> = {}): PlatformDriver`. It returns `{ ...linuxDriver(cfg), ...overrides }`. If a test overrides `instances`, `testDriver` still builds a real Linux driver. That is safe: at the base, the constructor of `InstanceService`, `passwdDirectory()`, `fileTrust()` and `realUpdateEnv()` read no file and start no process. Each file read waits for a method call. Keep it so.

- [ ] **Step 1: Write the failing tests**
  - `platform/linux/index.test.ts`:
    - `linuxDriver` on `HostPlatform.of("darwin")` has `backgroundPlatform` `undefined`.
    - On `HostPlatform.of("linux")` it has one.
    - `identityFor` is a function.
    - `definition` is `undefined`.
  - In `server/test/e2e.test.ts`, start a node with a driver whose `updater` is a spy. Expect the spy to be called once, with the hooks of the node's events.
  - Write the same test for `startHub` with its local hooks.
  - `cloner` test: `serviceCloner(cfg, undefined)` is `undefined`.
- [ ] **Step 2: Run and see them fail**
  - Run: `bun test server/test/platform server/test/instances/cloner.test.ts`
  - Expected: FAIL, because the modules and parameters do not exist yet.
- [ ] **Step 3: Implement the driver.**
  - `nodemain.ts` and `hubmain.ts` take `deps.driver` and drop every Linux default. Their only platform import is `import type { PlatformDriver } from "./platform/driver"`.
  - `index.ts` passes `linuxDriver(cfg)` to `startNode` or `startHub`.
  - `index.win.ts` passes `windowsDriver(cfg, ...)`.
  - `platform/linux/index.ts` imports the Linux files from their current feature paths until Tasks 4 to 8 move them. Allow this with a temporary Exception T in `eslint.config.js` for that one file. Its comment says that Task 9 removes it.
- [ ] **Step 4: Move the tests to `testDriver`.**
  - A test that passed `instances` or `update` passes them as overrides.
  - Keep each assertion.
- [ ] **Step 5: Shrink `LINUX_DEBT`** to the files that the walk from `index.win.ts` still reaches. The test tells you which entries to remove.
- [ ] **Step 6: Run the Global Constraints checks.** Expected: PASS.
- [ ] **Step 7: Checkpoint.** Ask the owner whether to push the branch for one Windows CI run. Task 3 is the riskiest change to `index.win.ts`. Do not wait for the answer: go on with Task 4.
- [ ] **Step 8: Commit** with the message `refactor(server): entry points pass a platform driver to startNode and startHub`.

### Task 4: Move the Linux SSH code

**Files:**
- Move to `server/src/platform/linux/`:
  - `ssh/node/wiring.ts` as `ssh.ts`
  - `ssh/node/LinuxGrantPlatform.ts`
  - `ssh/node/LinuxSshdMachine.ts`
  - `ssh/node/SshControl.ts` as `LinuxSshControl.ts`
  - `ssh/node/sshdcommand.ts`
  - Their tests move to the mirrored paths under `server/test/platform/linux/`.
- Modify: `server/src/ssh/api/node.ts`, `server/src/ssh/node/syncing.ts`, `server/src/ssh/index.ts`, `server/src/index.ts`, `server/src/platform/linux/index.ts`, `server/src/platform/windows/ssh.ts`

**Interfaces:**
- Produces: `createLinuxSsh(options: NodeSshOptions): LinuxNodeSsh`. This is `createNodeSsh` renamed.
- Produces: `class LinuxSshControl`. This is `SshControl` renamed.
- Produces: `sshdDropinMain(sub: string | undefined, deps?: Partial<SshdCommandDeps>): Promise<number>` in `platform/linux/sshdcommand.ts`. It holds the `sshd-dropin` block of `index.ts`. Tests pass `deps` with a fake drop-in, so that no test touches `/etc`. `platform/linux/index.ts` exports it.
- Produces: `sshManagedApi(options: Required<Pick<SshManagedOptions, "runAs" | "sshdReads" | "hostKeyFile">> & SshManagedOptions)`. It has no defaults (design decision 5).
- Produces: `withSync(instances: Instances, sync: () => Promise<void>): Instances` in `ssh/node/syncing.ts`. It holds the sync chain that `wiring.ts` and `winwiring.ts` each write today. This is ledger item m18 of PR #39.
- Produces: `ssh/index.ts` exports the `files.ts` helpers that the moved files use. Examples are `createPrivateFile`, `ensureInstanceFolder`, `ensureTopFolder` and `MAX_SOCKET_PATH`. Others are `stageFits`, `listenStaged`, `removeQuietly`, `removeEntry` and `Chown`. It also exports `SshdDropin`, `defaultRunAs` and `defaultSshdReads`. It stops exporting `LinuxSshdMachine` and `runSshdCommand`.

- [ ] **Step 1: Write the failing tests**
  - `platform/windows/ssh.win.test.ts`: `createWindowsSsh(...).sshManaged.sshdReads("alice", ".ssh/authorized_keys")` resolves to `"skipped"`.
  - In the same file: `sshManaged.runAs("alice", { shell: "sh", script: "true" }, 1000)` rejects with an `HttpError` of status 501 and the message `the node has no user switch`.
  - `platform/linux/sshdcommand.test.ts`: `sshdDropinMain("bogus")` with a fake drop-in in `deps` returns the same non-zero code that `runSshdCommand` gives for an unknown subcommand today.
  - `ssh/node/syncing.test.ts`: `withSync` calls `sync` after each method in `CHANGING` and not after `list`.
- [ ] **Step 2: Run and see them fail**
  - Run: `bun test server/test/platform server/test/ssh/node/syncing.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Move and rename** with `git mv`. Fix the imports by rule (k). Remove the `LinuxSshdMachine` default from `ssh/api/node.ts`, and give both wirings the explicit managed options of design decision 5.
- [ ] **Step 4: Remove the moved entries** from `LINUX_DEBT`.
- [ ] **Step 5: Run the Global Constraints checks.** Expected: PASS.
- [ ] **Step 6: Commit** with the message `refactor(server): move the Linux SSH code to platform/linux`.

### Task 5: Move the Linux instance backend

**Files:**
- Move to `server/src/platform/linux/`:
  - `instances/InstanceService.ts` as `LinuxInstances.ts`
  - `instances/unit.ts`
  - `instances/daemonunit.ts`
  - `instances/owner.ts`
  - `instances/trust.ts`
  - Their tests move to the mirrored paths, for example `test/instances/InstanceService.test.ts` becomes `test/platform/linux/LinuxInstances.test.ts`. The helper `test/instances/alltrusted.ts` moves with the tests that use it.
- Create: `server/src/instances/types.ts`, `server/src/instances/naming.ts`, `server/src/platform/linux/users.ts`
- Modify: `server/src/instances/index.ts`, `server/src/shared/users.ts`, `server/src/platform/linux/index.ts`, `server/src/platform/linux/ssh.ts`, `server/src/platform/windows/WinInstances.ts`

**Interfaces:**
- Produces in `instances/types.ts`: `Instance`, `Instances`, `UpdateResult`, `UsersInfo`, `TrustStore` and `TrustOwner`. Their bodies do not change.
- Produces in `instances/naming.ts`: `instanceId(absPath: string): string`, `isValidName(name: string): boolean` and `defaultName(cfg: Pick<Config, "namePrefix">, absPath: string): string`. The Windows instances use them too.
- Produces: `class LinuxInstances implements Instances`. This is `InstanceService` renamed.
- Produces: `passwdDirectory` in `platform/linux/users.ts`. `SystemUser`, `UserDirectory` and `USER_NAME_RE` stay in `shared/users.ts`.
- Consumes: `platform/linux/ssh.ts` now imports `SSH_RUN_DIR` and `runAsFor` from `./unit`.

- [ ] **Step 1: Move the tests first** with `git mv`, and point their imports at the new paths.
  - Run: `bun test server/test/platform/linux`
  - Expected: FAIL with `Cannot find module`.
- [ ] **Step 2: Split and move the source.**
  - `instances/index.ts` exports `types.ts` and `naming.ts` and nothing from the moved files.
  - The `bunRunner` re-export in the old `InstanceService.ts` goes away. Callers import it from `shared/runner.ts`.
- [ ] **Step 3: Remove the moved entries** from `LINUX_DEBT`.
- [ ] **Step 4: Run the Global Constraints checks.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `refactor(server): move the systemd instance backend to platform/linux`.

### Task 6: Move the Linux updater

**Files:**
- Move: `updates/serviceupdate.ts` to `platform/linux/update.ts`, `updates/realupdate.ts` to `platform/linux/updateenv.ts`, and `updates/installs.ts` to `platform/linux/installs.ts`. Move their tests the same way.
- Modify: `server/src/updates/updater.ts`, `server/src/updates/index.ts`, `server/src/updates/tracker.ts`, `server/src/shared/runner.ts`, `server/src/app.ts`, `server/src/platform/linux/index.ts`, `server/src/platform/windows/index.ts`, `server/src/platform/windows/update.ts`

**Interfaces:**
- Produces in `updates/updater.ts`, next to `Updater`:
  - `StepName`, `UpdateHooks`, `ClientResult`, `UpdateReport` and `UpdateRefused`
  - `ClientLookup`, `ClientVersion`, `ClientVersionsLookup`
  - `createClientVersions(io: ClientVersionIo, options: { clients: ClientLookup }): ClientVersionsLookup`, where `ClientVersionIo = { run: ...; runAsync?: ... }` has the signatures of `run` and `runAsync` today
- Produces in `shared/runner.ts`: `run` and `runAsync`, moved from `realupdate.ts` with the same signatures.
- Produces in `platform/linux/update.ts`: `SERVICE_BIN`, `SERVICE_UNIT`, `SERVICE_UNIT_PATH`, `STAY_ACTIVE_SECONDS`, `UpdateEnv`, `FindClientsInput`, `findClients`, `clientsOf`, `watchdogScript` and `createServiceUpdater`.
- Produces in `platform/linux/updateenv.ts`: `realUpdateEnv`, `registryStat`, `trustedClientCheck` and `RegistryFs`.
- Produces: `registryPath()` in `installs.ts` takes no parameters. This is ledger item m24 of PR #39.

- [ ] **Step 1: Move the tests first** and point them at the new paths.
  - Run: `bun test server/test/platform/linux server/test/updates`
  - Expected: FAIL with `Cannot find module`.
- [ ] **Step 2: Split and move the source.**
  - `updates/index.ts` no longer exports `realUpdateEnv` or `clientsOf`.
  - `platform/windows/` takes `run`, `runAsync` and `createClientVersions` from their new homes.
- [ ] **Step 3: Remove the moved entries** from `LINUX_DEBT`.
- [ ] **Step 4: Run the Global Constraints checks.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `refactor(server): move the systemd updater to platform/linux`.

### Task 7: Move the Linux background sessions

**Files:**
- Move: `sessions/background/LinuxBackground.ts` to `platform/linux/LinuxBackground.ts`, and `sessions/background/linux.ts` to `platform/linux/background.ts`. Move their tests the same way.
- Modify: `server/src/sessions/index.ts`, `server/src/platform/linux/index.ts`, `server/test/sessions/api/session.test.ts`

**Interfaces:**
- Produces: `sessions/index.ts` exports no `LinuxBackground`. It still exports the `BackgroundPlatform` types. `LinuxBackground.forHost(host: HostPlatform)` keeps its signature.

- [ ] **Step 1: Move the tests first**, then run `bun test server/test/platform/linux`. Expected: FAIL with `Cannot find module`.
- [ ] **Step 2: Move the source** with `git mv`. Fix the imports by rule (k).
- [ ] **Step 3: Remove the moved entries** from `LINUX_DEBT`.
- [ ] **Step 4: Run the Global Constraints checks.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `refactor(server): move the Linux background sessions to platform/linux`.

### Task 8: Make the configuration defaults explicit

**Files:**
- Create: `server/src/platform/linux/config.ts`
- Modify: `server/src/config/parse.ts`, `server/src/config/file.ts`, `server/src/config/index.ts`, `server/src/index.ts`, `server/src/platform/linux/index.ts`
- Modify: the tests that call `parseConfig` or `loadConfigFile`: `config/parse.test.ts`, `config/parse.win.test.ts`, `auth/proxy.test.ts`, `hosts/client.test.ts` and `platform/linux/unit.test.ts`. If `test/testdriver.ts` parses a configuration, update it too.

**Interfaces:**
- Produces: `LINUX_CONFIG_DEFAULTS: ConfigDefaults` in `platform/linux/config.ts`, the twin of `WINDOWS_CONFIG_DEFAULTS` in `platform/windows/config.ts`.
- Produces: the `defaults: ConfigDefaults` option of `parseConfig` and `loadConfigFile` becomes required. `config/index.ts` exports `HUB_STATE_DIR` so that `platform/linux/config.ts` can use it.

- [ ] **Step 1: Write the failing test.** In `config/parse.test.ts`, add a call `parseConfig(text)` without options, with `// @ts-expect-error defaults is required` on the line above it.
  - Run: `bun run typecheck`
  - Expected: FAIL with an unused `@ts-expect-error`.
- [ ] **Step 2: Move the constant and make the option required.** Update each caller.
- [ ] **Step 3: Run the Global Constraints checks.** Expected: PASS. ledger item m28 of PR #39 says that no test pins the hub `stateDir` fallback under Windows defaults. Add that test now: a hub configuration parsed with `WINDOWS_CONFIG_DEFAULTS` gets the mode error, and one parsed with `LINUX_CONFIG_DEFAULTS` gets `HUB_STATE_DIR`.
- [ ] **Step 4: Commit** with the message `refactor(config): each entry point passes its platform defaults`.

### Task 9: Final guards, markers and documents

**Files:**
- Modify: `server/test/platform-boundary.test.ts`, `eslint.config.js`, `scripts/eslint/serverlayout.js`, `server/test/eslint-layout.test.ts`
- Modify: `scripts/ci/binary-markers.ts`, `server/test/binary-markers.test.ts`, `.github/workflows/ci.yml`
- Modify: `server/CLAUDE.md`, `docs/development.md`
- Modify: `.serena/memories/core.md` and `.serena/memories/conventions.md`. They still describe the flat layout of an older version.

**Interfaces:**
- Produces: `LINUX_MARKERS = ["systemd-run", "loginctl"] as const`, next to `WINDOWS_MARKERS`.
- Produces: `checkBinary(kind: "linux" | "windows", file: string): string[]`.
  - A Linux binary must hold every Linux marker and no Windows marker.
  - A Windows binary must hold every Windows marker and no Linux marker.
  - The CLI becomes `bun scripts/ci/binary-markers.ts linux|windows <binary>`, with exit codes 0, 1 and 2 as today.

- [ ] **Step 1: Write the failing tests**
  - `binary-markers.test.ts`:
    - `checkBinary("windows", ...)` on a file with `reg.exe openssh-ssh-agent loginctl` names `contains loginctl`.
    - `checkBinary("linux", ...)` on a file with `systemd-run` but without `loginctl` names `does not contain loginctl`.
    - A missing file fails for both kinds.
  - `platform-boundary.test.ts`: delete the `LINUX_DEBT` test. Its list must be empty at this point. If it is not empty, the task fails.
  - Add `test("the walk from index.win.ts reaches platform/windows/index.ts and platform/driver.ts")`. This guards against a walk that silently reaches nothing.
  - `eslint-layout.test.ts`: `server/src/platform/linux/x.ts` importing `../../instances/types` reports `feature` (rule k).
- [ ] **Step 2: Run and see them fail**
  - Run: `bun test server/test/binary-markers.test.ts server/test/eslint-layout.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Delete Exception T. `platform/linux/index.ts` must import only `./` files, feature `index.ts` files, `shared/` files and `../driver`.
  - Make rule (k) apply to `platform/**`.
  - In `ci.yml`, the test job runs `binary-markers.ts linux dist/claude-rc-launcher` and the windows job runs `binary-markers.ts windows dist/claude-rc-launcher-win-x64.exe`.
- [ ] **Step 4: Update the documents.**
  - `server/CLAUDE.md`: write the driver pattern, the rules (i), (j) and (k), and where a new platform piece goes: an interface in the feature and one file in each OS folder.
  - `docs/development.md`: the CI marker step.
  - `.serena/memories/core.md` and `conventions.md`: the feature folders and the platform folders.
- [ ] **Step 5: Run the Global Constraints checks**, plus the marker checks below.
  - Run: `bun run build && bun scripts/ci/binary-markers.ts linux dist/claude-rc-launcher && bun scripts/ci/binary-markers.ts windows dist/claude-rc-launcher-win-x64.exe`
  - Expected: PASS. At the base, `grep -c -a systemd-run` on the `.exe` found 2. Now it finds 0.
- [ ] **Step 6: Commit** with the message `refactor(server): symmetric platform guards and binary markers`.
- [ ] **Step 7: Checkpoint.** Ask the owner to push for a Windows CI run before the final review. A green `windows` job is required before the branch is offered for merge.

### Task 10 (needs the owner's yes): The user switch moves to the Linux driver

**Files:**
- Create: `server/src/platform/linux/asuser.ts`
- Modify: `server/src/shared/asuser.ts`, `server/src/platform/linux/LinuxInstances.ts`, `server/src/platform/linux/ssh.ts`, `server/src/instances/cloner.ts`
- Modify: `server/test/shared/asuser.test.ts`
- Create: `server/test/platform/linux/asuser.test.ts`

**Interfaces:**
- Produces: `Identity` gains `wrap?(cmd: string, args: string[]): { cmd: string; args: string[] }`.
- Produces: `setprivWrap(uid: number, gid: number, findProgram?: () => string | undefined): Identity["wrap"]` and `findSetpriv` in `platform/linux/asuser.ts`.
- Produces: `asUser(id: Identity, cmd: string, args: string[])` builds the same `env` as today. With `uid` and `gid` undefined it returns the plain command. With `wrap` set it returns `wrap(cmd, args)`. With `uid` and `gid` set and no `wrap` it throws `the node has no user switch`.

- [ ] **Step 1: Write the failing tests**
  - `shared/asuser.test.ts`: `asUser({ home: "/h", path: "/p", uid: 1000, gid: 1000 }, "git", [])` throws `the node has no user switch`.
  - The same identity with `wrap: (cmd, args) => ({ cmd: "W", args: [cmd, ...args] })` gives `{ cmd: "W", args: ["git"] }`.
  - `platform/linux/asuser.test.ts`: `setprivWrap(1000, 1000, () => "/usr/bin/setpriv")("git", ["status"])` equals `{ cmd: "/usr/bin/setpriv", args: ["--reuid", "1000", "--regid", "1000", "--init-groups", "--", "git", "status"] }`.
  - In the same file: with `() => undefined` it throws `setpriv is not installed`.
- [ ] **Step 2: Run and see them fail**
  - Run: `bun test server/test/shared/asuser.test.ts server/test/platform/linux/asuser.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Three functions build an identity on Linux: `LinuxInstances.identityFor`, `LinuxInstances.identityOf` and `accountIdentity` in `platform/linux/ssh.ts`. Each one that sets `uid` and `gid` also sets `wrap`.
  - `cloner.ts` keeps its 127 exit check, but it reads the program name from the wrapped command instead of the literal `"setpriv"`.
  - Add `"/usr/bin/setpriv"` to `LINUX_MARKERS`.
- [ ] **Step 4: Run the Global Constraints checks and the marker checks.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `refactor(server): the Linux driver owns the user switch`.

## Not in this plan

- The web guesses the path format of a node from the text: `web/src/lib/features/sessions/format.ts`, `viewkind.ts`, `new-instance/crumbs.ts` and `instances/pending.ts`. A separate plan can let the node send the parts of a path. That plan also fixes the split of a Linux name that holds `\`.
- `windowsDataDir` in `platform/windows/config.ts` falls back to `"C:\ProgramData"` in a plain string, so the value is `C:ProgramData`. The bug is older than this branch and needs its own fix.
- Splitting the hub and node routes of `app.ts`.
