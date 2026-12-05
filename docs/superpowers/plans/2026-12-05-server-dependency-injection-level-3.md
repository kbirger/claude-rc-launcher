# Server Dependency Injection Level 3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the parts that touch the machine required, remove every `NODE_ENV` test from `server/src/`, and keep one copy each of the updater frame, the instance guard and the keyed queue.

**Architecture:** Small shared classes first. Then a test driver that can only reach fake SSH parts, while the old guards still exist. Then required parts, with real ones built in a `wiring.ts` of each platform folder. A lint rule keeps tests away from the real builders.

**Tech Stack:** Bun, TypeScript, Hono, ESLint flat config.

**Spec:** `docs/superpowers/specs/2026-12-05-server-dependency-injection-level-3-design.md`

## Global Constraints

- No change of behavior in production. Error statuses and message texts stay.
- No two owners share a lock or a queue that they did not share before.
- No test is removed unless something else covers its behavior. List each removal and its cover in the commit body.
- At most 4 parameters and 60 lines for a function. Complexity 7, 5 in `api/`, 10 in tests. Names of two characters or more.
- No new `as never` or `as unknown as`.
- A platform folder imports a feature only through its `index.ts`. The platform folders never import each other. The Linux binary holds no Windows code.
- Use Serena tools for lookups, edits and refactors.
- Never stage `.claude/settings.json`. Do not push without a request.
- "Verify all" means `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check`. All pass. Windows tests run only in CI.
- Commit messages end with the attribution line of the session.

## Review Focus

- Two instance calls for one id at the same time: the second gets the same 409 text as today, on both platforms.
- A request for an unknown id while that id is busy: Windows answers 409 first, as today (Task 3).
- An updater run that throws before it starts: the lock is free again for the next run (Task 2).
- A production start of `linuxDriver`: the real parts still honor `sshDir` and `deploySkill` from `NodeSshOptions` (Task 7).
- A node with `installSkill = false`: no skill is deployed on either platform (Tasks 7 and 8).

---

### Task 1: One keyed queue

**Files:**
- Create: `server/src/shared/KeyedQueue.ts`, `server/test/shared/KeyedQueue.test.ts`
- Delete: `server/src/ssh/node/AccountQueue.ts` and its test, if one exists (move its cases)
- Modify: `shared/safefile.ts` (`serial`), `platform/linux/trust.ts`, `platform/windows/trust.ts`, `platform/linux/LinuxInstances.ts` (`serialDaemon`, `daemonRuns`), `ssh/node/ManagedKeyInstaller.ts`, `dependency-injection/sshnode.ts`

**Interfaces:**
- Produces: `class KeyedQueue { run<Value>(key: string, work: () => Promise<Value>): Promise<Value>; isBusy(key: string): boolean }`
- `ManagedKeyInstaller` deps: `queue: KeyedQueue` (required). `sshManagedRouter` passes `new KeyedQueue()`.

- [ ] **Step 1: Write the failing tests** in `KeyedQueue.test.ts`: `"runs the work of one key one after the other"` (second work starts only after the first resolves), `"a failure does not stop the next work"` (first rejects with its own error, second resolves), `"keys do not wait for each other"`, `"isBusy is false after the last work ends"`.
- [ ] **Step 2:** Run `bun test server/test/shared/KeyedQueue.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Move the body of `AccountQueue` into `KeyedQueue`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Replace the four other copies. Each owner holds its own instance: one at module level in `safefile.ts`, one in each `trust.ts` factory, one field in `LinuxInstances`, one for each `ManagedKeyInstaller`.
- [ ] **Step 6:** Verify all. Commit `refactor(server): one keyed queue`.

### Task 2: One updater frame

**Files:**
- Create: `server/src/updates/SingleRunUpdater.ts`, `server/test/updates/SingleRunUpdater.test.ts`
- Modify: `updates/index.ts`, `platform/linux/update.ts` (`createServiceUpdater`), `platform/windows/update.ts` (`createWindowsUpdater`)

**Interfaces:**
- Produces: `class SingleRunUpdater implements Updater`, `constructor(options: { hooks?: UpdateHooks; refuseUnlessInstalled(): void; execute(reporter: UpdateReporter, release: string | undefined): Promise<UpdateReport> })`, `run(release?: string): Promise<UpdateReport>`.
- Both factory functions keep their signatures. Their tests do not change.

- [ ] **Step 1: Write the failing tests:** a bad tag throws `UpdateRefused` 400 `release must be a version tag such as v1.2.3`; a second run during a run throws 409 `another update is running on this machine`; a throwing `refuseUnlessInstalled` leaves the next run allowed; a report with status `restarting` keeps the lock; an `execute` that throws a plain `Error` calls the `failed` step hook with its message, rethrows it and frees the lock; an `UpdateRefused` from `execute` calls no step hook.
- [ ] **Step 2:** Run the new test file. Expected: FAIL.
- [ ] **Step 3:** Implement from the body of `createServiceUpdater`. The order stays: tag test, busy test, then the install test inside the `try`.
- [ ] **Step 4:** Use it in both factories. Run `bun test server/test/updates server/test/platform/linux/update.test.ts`. Expected: PASS.
- [ ] **Step 5:** Verify all. Commit `refactor(server): one updater frame for both platforms`.

### Task 3: One instance operation guard

**Files:**
- Create: `server/src/instances/OperationGuard.ts`, `server/test/instances/OperationGuard.test.ts`
- Modify: `instances/index.ts`, `platform/linux/LinuxInstances.ts` (`start`, `conflict`, `stop`, `restart`, `update`, `change`), `platform/windows/WinInstances.ts` (`start`, `stop`, `restart`, `update`)

**Interfaces:**
- Produces: `class OperationGuard<Info = undefined>` with `isBusy(id): boolean`, `info(id): Info | undefined`, `requireIdle(id): void` (409 `operation in progress`), `begin(id, info?: Info): () => void`, `beginChange(id): () => void` (409 `change in progress` when another change holds the id, else 409 `operation in progress` when busy; it marks the id busy; the release frees both). The class owns its `ChangeLock`.
- `LinuxInstancesDeps.guard?: OperationGuard<string>` and `WinDeps.guard: OperationGuard`, each with a new instance as default, like the other deps of these classes.

- [ ] **Step 1: Write the failing tests:** each 409 with its text and order; a refused `beginChange` leaves the change lock free; the release makes the id idle; `info` returns the value of `begin`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Add to `WinInstances.test.ts` the case `"an unknown id that is busy answers 409, not 404"` with a guard that already holds the id. Replace `inflight` and `changes` in both classes. Keep each method's order: `requireIdle`, then Windows `requireEntry`, then `begin`.
- [ ] **Step 5:** Run `bun test server/test/instances server/test/platform`. Expected: PASS.
- [ ] **Step 6:** Verify all. Commit `refactor(server): one instance operation guard`.

### Task 4: GitHub login manager class

**Files:**
- Create: `server/src/instances/GhLogins.ts`, `server/test/instances/GhLogins.test.ts`
- Modify: `instances/ghlogin.ts` (remove `createLoginManager`; keep the types, `bunLoginSpawner`, `realLoginClock`), `instances/cloner.ts` (type import), `dependency-injection/cloner.ts`

**Interfaces:**
- Produces: `class GhLogins implements LoginManager`, `constructor(deps: { run: Runner; identityFor: IdentityFor; spawn: LoginSpawner; clock: LoginClock; missingTool })`. All required.
- `dependency-injection/cloner.ts` passes the given test values, else `bunLoginSpawner` and `realLoginClock`.

- [ ] **Step 1: Write the failing tests** with a fake spawner: two `start` calls for one account spawn once; `status` of an unknown id rejects with 404 `unknown login`; a throwing spawner gives 500 `<missingTool result> is not installed`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement from `createLoginManager`. The three maps become fields.
- [ ] **Step 4:** Run `bun test server/test/instances`. Expected: PASS.
- [ ] **Step 5:** Verify all. Commit `refactor(server): login manager class with required parts`.

### Task 5: A test driver that cannot reach the machine

**Files:**
- Create: `server/test/fakessh.ts`
- Modify: `server/test/testdriver.ts`, `test/ssh/e2e.test.ts`, `test/ssh/api/local.test.ts` (their `nodeSsh: createLinuxSsh`)

**Interfaces:**
- Produces: `fakeLinuxSsh: NodeSshFactory`. It calls today's `createLinuxSsh` and fills each missing value: `dir` (a new temporary folder), `users` (an empty directory), `isRoot` (false), `deploySkill` (does nothing), `log`. `sshd` stays as given.
- `testDriver(cfg, overrides)` sets `ssh: fakeLinuxSsh` before the overrides.

- [ ] **Step 1: Write the failing test** in `server/test/testdriver.test.ts`: `testDriver(cfg).ssh` builds without a `dir` and without a `deploySkill`, and the `dir` of its grant routes is under `os.tmpdir()`.
- [ ] **Step 2:** Run it. Expected: FAIL, `needs a dir under test`.
- [ ] **Step 3:** Implement, and point the two tests at `fakeLinuxSsh`. The test `startHub without sshDir is refused under test` goes. Its cover is the new test of Step 1.
- [ ] **Step 4:** Verify all. Commit `test(server): the test driver uses fake SSH parts`.

### Task 6: Required runners

**Files:**
- Modify: `ssh/node/commands.ts`, `ssh/index.ts`, `platform/linux/LinuxSshdMachine.ts`, `LinuxElevateMachine.ts`, `sshdcommand.ts`, `elevatecommand.ts`, `ssh.ts`, `platform/linux/index.ts`, `platform/windows/ssh.ts`, `index.ts`, their tests
- Create: `server/src/platform/linux/wiring.ts`

**Interfaces:**
- Produces in `ssh/`: `type ScriptRunner = (command: { cmd: string; args: string[]; env?: Record<string, string> }, script: string, timeoutMs?: number) => Promise<{ code: number; stderr: string; stdout: string }>`; `const runScript: ScriptRunner`; `defaultRunAs(identityFor: IdentityFor | undefined, run: ScriptRunner)`.
- Machines: `options.run` required. Each file exports its real runner: `spawnSshdTool`, `spawnElevateTool`.
- `sshdDropinMain(sub, deps)` requires `deps.dropin`; `elevateMain(argv, deps)` requires `deps.installer`.
- `wiring.ts` exports `realSshdDropin(command?: string): SshdDropin` and `realElevateInstaller(): ElevateInstaller`; `platform/linux/index.ts` re-exports them for `index.ts`.

- [ ] **Step 1: Change the tests first.** `defaultRunAs` tests pass a recording runner and assert the command and script that it got for `sh` and for `powershell`; the 501 `the node has no user switch` case stays. `defaultSshdReads` without a drop-in expects 500 `the node has no sshd check`. Machine tests pass a fake `run`. Remove the three `under test ... refuses` cases of `node.managed.test.ts`; their cover is the required parameter. In `ssh.win.test.ts` the branch proof uses the recording runner.
- [ ] **Step 2:** Run `bun run typecheck`. Expected: FAIL at the new arguments.
- [ ] **Step 3:** Implement. Delete `refuseUnderTest` and both `defaultRun` guards. `createLinuxSsh` and the Windows `managedRoutes` pass `runScript` for now. `NodeSshOptions` gets an optional `runScript` so that `fakeLinuxSsh` gives one that rejects.
- [ ] **Step 4:** Verify all. Commit `refactor(server): the real command runners are required parts`.

### Task 7: Linux SSH class

**Files:**
- Create: `server/src/platform/linux/LinuxNodeSsh.ts`
- Modify: `platform/linux/ssh.ts` (keeps `accountIdentity`, `removeGrantFiles`), `wiring.ts`, `index.ts`, `ssh/node/types.ts`, `test/fakessh.ts`, `test/platform/linux/ssh.test.ts`

**Interfaces:**
- Produces: `interface LinuxSshParts { dir: string; users: UserDirectory; isRoot: () => boolean; log: (line: string) => void; sshd: SshdDropin | undefined; deploySkill: NonNullable<NodeSshOptions["deploySkill"]>; skillText: () => string; runScript: ScriptRunner }`
- `class LinuxNodeSsh { constructor(options: NodeSshOptions, parts: LinuxSshParts); nodeSsh(): LinuxSshWiring }`. The old type `LinuxNodeSsh` is renamed to `LinuxSshWiring`.
- `wiring.ts`: `realLinuxSshParts(options: NodeSshOptions): LinuxSshParts` (a value in `options` wins) and `createLinuxSsh: NodeSshFactory`.
- `NodeSshOptions.runScript` from Task 6 is removed if nothing else gives it.

- [ ] **Step 1: Change the tests first.** `ssh.test.ts` builds `new LinuxNodeSsh(options, parts).nodeSsh()` through one helper that gives fake parts. Add to `index.test.ts`: `realLinuxSshParts` keeps a given `dir` and `deploySkill`, and without them gives `/run/claude-rc-ssh`. Add `installSkill = false deploys nothing` if no case covers it. The two guard tests (`needs a dir under test`, `needs a deploySkill under test`) go; their cover is the required parts.
- [ ] **Step 2:** Run `bun test server/test/platform/linux`. Expected: FAIL.
- [ ] **Step 3:** Implement. The closures `checking`, `sync` and `settled` become fields; `start` and `stop` become methods. Delete `refuseLiveDefaults` and `withDefaults`. `fakeLinuxSsh` builds the class with fake parts, and its `runScript` rejects.
- [ ] **Step 4:** Run the same command, then verify all. Expected: PASS. Commit `refactor(server): Linux SSH wiring is a class with required parts`.

### Task 8: Windows SSH parts

**Files:**
- Create: `server/src/platform/windows/wiring.ts`
- Modify: `platform/windows/ssh.ts`, `WinSshNode.ts`, `index.ts`, `sshfiles.ts` (export the real icacls runner), `test/platform/windows/ssh.win.test.ts`

**Interfaces:**
- Produces: `interface WinSshParts { checkClient: () => Promise<SshClientCheck>; sid: () => string; icacls: RunIcacls; transports: (sid: () => string) => { control: () => AgentTransport; agent: (grantId: string) => AgentTransport }; deploySkill: NonNullable<NodeSshOptions["deploySkill"]>; runScript: ScriptRunner; log: (line: string) => void }`
- `createWindowsSsh(options: WindowsSshOptions, parts: WinSshParts): NodeSsh`; `new WinSshNode(options, parts)` builds its managed routes from them. `winClient`, `winSid`, `winIcacls`, `winTransports` leave `WindowsSshOptions`.
- `wiring.ts`: `realWindowsSshParts(options: NodeSshOptions): WinSshParts`; `windowsDriver` uses it.

- [ ] **Step 1: Change the tests first.** One helper in `ssh.win.test.ts` gives fake parts. A test that relied on the silent skip of the skill passes a deployer that does nothing. Keep or add the `installSkill = false` case.
- [ ] **Step 2:** Run `bun run typecheck`. Expected: FAIL.
- [ ] **Step 3:** Implement. Remove the `NODE_ENV` line of `deploySkill`.
- [ ] **Step 4:** Run `grep -rn NODE_ENV server/src`. Expected: no output. Verify all. Run `bun run build:win`. Expected: it builds. Commit `refactor(server): Windows SSH parts are required`.

### Task 9: Lint rule and documents

**Files:**
- Modify: `eslint.config.js`, `server/test/eslint-layout.test.ts`, `server/CLAUDE.md`, Serena memory `core`

**Interfaces:**
- Consumes: `linuxDriver`, `windowsDriver`, `createLinuxSsh`, `realLinuxSshParts`, `realWindowsSshParts`, `realSshdDropin`, `realElevateInstaller`, `spawnSshdTool`, `spawnElevateTool`, `runScript`, `bunLoginSpawner`.
- Exempt: `server/test/testdriver.ts`, `server/test/platform/linux/index.test.ts`, `server/test/instances/ghlogin.test.ts`.

- [ ] **Step 1: Write the failing test** in `eslint-layout.test.ts`: a file under `server/test/` that imports `linuxDriver`, and one that imports `realLinuxSshParts`, each give an error that names the rule; `server/test/testdriver.ts` gives none.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement with `no-restricted-imports` (`patterns` with `importNames`) for `server/test/**`, or a rule in `serverlayout.js` if a later block would replace other options. Fix each test that the rule reports. An `import()` of these names is not covered; say so in the rule comment.
- [ ] **Step 4:** In `server/CLAUDE.md`, under "Platform drivers", say: each platform has a `wiring.ts` that creates the real parts; a class that touches the machine requires them; tests use `testDriver` and fake parts. Update the Serena memory `core` the same way.
- [ ] **Step 5:** Verify all. Run `bun run build`. Expected: it builds. Commit `chore(lint): tests cannot import the real machine builders`.
