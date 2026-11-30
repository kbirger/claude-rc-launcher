# Platform Seams Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the operating system differences of the backend behind interfaces. Shared code stops reading `process.platform`. The Linux binary stops carrying Windows code.

**Architecture:** Two new classes in `server/src/shared/` hold the facts. `PathRules` gives path rules by platform name. `HostPlatform` describes this machine. Platform behavior that is more than a fact gets an interface with one class per platform: background sessions, the SSH wiring, the client lookup and the configuration defaults. The composition root picks the classes. A test walks the imports of `index.ts` and fails on any Windows file.

**Tech Stack:** Bun, TypeScript, `bun test`, ESLint flat configuration with the `server-layout` plugin.

**Spec:** No separate spec. The design comes from the review in chat on 2026-11-30. The decisions are in this header and in "Design decisions".

## Base

Worktree `/root/git/claude-rc-launcher-platform`, branch `refactor/platform-seams`, made from `origin/main` at `1ac76b0`.

## Design decisions

1. A path rule depends on whose path it is. The hub applies Windows rules to the paths of a Windows node. So `PathRules.for(platform)` takes a name and does not read the host.
2. `HostPlatform.current()` is the only reader of `process.platform` outside the composition root and `win/`.
3. An unknown platform, for example `darwin`, keeps the behavior of today: POSIX rules, POSIX file modes, no procfs, no fd lookup, and no background sessions.
4. A feature can still import a `win/` file directly, as `server/CLAUDE.md` allows. The goal is reachability. No file under `win/` and no `Windows*` or `winwiring.ts` file is reachable from `index.ts` through value imports.
5. Out of scope:
   - `cli/`.
   - `SystemType "windows"` in `ssh/TargetStore.ts`, `ssh/keyfile.ts` and `ssh/hub/SshTargetService.ts`. It describes a remote SSH target, not this host.
   - `runSshdCommand` in `ssh/node/sshdcommand.ts`. The composition root passes it the platform, and it refuses anything but Linux.
   - `defaultName` in `instances/unit.ts`. It reads the shape of a path that a node sent.

## Global Constraints

- Behavior does not change. The existing tests pass with the same assertions. A task can move a test to another file. A task can delete a test that only covers a Windows hub. Each such test is named in the commit message.
- Layout rules from `server/CLAUDE.md`:
  - A file with one main class has the PascalCase name of the class. A file with no class has a lowercase name.
  - `shared/` imports nothing outside `shared/`.
  - A feature imports another feature only through its `index.ts`. `win/` also imports a feature only through its `index.ts`. The composition root (`index.ts`, `index.win.ts`, `hubmain.ts`, `nodemain.ts`, `app.ts`) is exempt.
  - Tests live in `server/test/` with the same path as the source file and `.test.ts` added. A test that needs Windows ends in `.win.test.ts`.
- Each new or renamed test of Windows code goes into the explicit test list of the `windows` job in `.github/workflows/ci.yml`.
- Never export a Windows wiring file from `ssh/index.ts`. Exception 1 in `eslint.config.js` explains the cycle.
- Error messages keep their exact text. Two examples: `mode must be "node": a Windows machine runs as a node only` and `instance.scope is not supported on Windows`.
- If a task makes a comment false, the task updates it. Known comments: the header of `index.win.ts`, Exception 1 in `eslint.config.js`, and the `win/` paragraph of `server/CLAUDE.md`.
- Docs and comments use plain English: no contractions, no semicolons, no em-dashes.
- Stage files by name. Never stage `.claude/`.
- End each commit message with the attribution line of the session.
- No push during the tasks. The owner approves the push at the end.

## Review Focus

1. A security check turns off silently. If `host.fdPath` is missing, the `/proc/self/fd` checks in `shared/safefile.ts`, `sessions/files.ts` and `sessions/SettingsFile.ts` do not run. If that happens today, no test fails. Task 3 adds a test for each check on a Linux host.
2. A Windows path in another case. Under Windows rules, `C:\Users\A\x` is inside `c:\users\a`. Under POSIX rules, `/home/A/x` is not inside `/home/a`. Task 1 tests both.
3. Background sessions on a host that is not Linux. Today `darwin` answers 501. Task 4 keeps that and tests it.
4. The SSH setting on Linux. Today a Linux node always offers `sshRequests`. Task 6 keeps that and tests it.
5. The Windows client list after the move. The registry value comes first, then the first `claude-rc.exe` on `PATH`, then Program Files. The same file in another case is listed once. Task 7 tests it.

---

### Task 0: Baseline

**Files:** none.

- [ ] **Step 1: Run the checks at the base**

Run: `cd /root/git/claude-rc-launcher-platform && export PATH=$HOME/.bun/bin:$PATH && bun run typecheck && bun run lint:source && bun run test && bun run build && bun run build:win`
Expected: each command passes. Write each failure and its test name into the ledger.

- [ ] **Step 2: Run the Windows test list on Linux**

Run the `bun test` line of the `windows` job in `.github/workflows/ci.yml`.
Expected: record which files pass on Linux. A later task can check those files here. The rest is checked only by CI after the push.

- [ ] **Step 3: Record what the Linux binary contains**

Run: `grep -a -c 'reg.exe' dist/claude-rc-launcher`
Expected: a number above 0. Task 7 makes it 0.

### Task 1: Path rules

**Files:**
- Create: `server/src/shared/PathRules.ts`
- Test: `server/test/shared/PathRules.test.ts`
- Modify: `server/src/shared/paths.ts`: `norm`, `within`, `under` and `absRefused`
- Modify: `server/src/instances/folders.ts:56-58`: `sameDir`
- Modify: `server/src/sessions/touched.ts:79-80`
- Modify: `server/src/sessions/api/session.ts:146-149`: `pathApi`
- Modify: `server/src/sessions/PinnedRoot.ts:153-156`
- Modify: `server/src/sessions/files.ts`: the import-time `const win` at line 63, and its users
- Modify: `server/src/config/Tbl.ts:6`: `isAbs`

**Interfaces:**
- Produces:

```ts
export type PathFamily = "win32" | "posix";
export class PathRules {
  static for(platform: string): PathRules; // "win32" gives the win32 rules, any other name the posix rules
  readonly family: PathFamily;
  readonly sep: "\\" | "/";
  resolve(...parts: string[]): string;
  join(...parts: string[]): string;
  dirname(path: string): string;
  basename(path: string): string;
  isAbsolute(path: string): boolean;
  /** The comparison key of a path: lower case under win32, unchanged under posix. */
  fold(path: string): string;
  same(left: string, right: string): boolean;
  /** True when `target` is `root` or inside it. Both are resolved paths. */
  within(target: string, root: string): boolean;
  /** The names of a relative path. win32 splits on both separators, posix on "/" only. */
  split(rel: string): string[];
}
```

`PathRules.for` returns one of two frozen instances. `within` keeps the logic of `shared/paths.ts:within` today.

- [ ] **Step 1: Write the failing tests**

```ts
test("win32 rules fold the case", () => {
  const rules = PathRules.for("win32");
  expect(rules.within("C:\\Users\\A\\x", "c:\\users\\a")).toBe(true);
  expect(rules.same("C:\\A", "c:\\a")).toBe(true);
  expect(rules.split("a\\b/c")).toEqual(["a", "b", "c"]);
});
test("posix rules keep the case", () => {
  const rules = PathRules.for("linux");
  expect(rules.within("/home/A/x", "/home/a")).toBe(false);
  expect(rules.within("/home/ab", "/home/a")).toBe(false);
  expect(rules.within("/home/a", "/home/a/")).toBe(true);
  expect(rules.split("a\\b/c")).toEqual(["a\\b", "c"]);
});
test("an unknown platform gets the posix rules", () => {
  expect(PathRules.for("darwin").family).toBe("posix");
});
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/shared/PathRules.test.ts`
Expected: FAIL. The module does not exist.

- [ ] **Step 3: Implement `PathRules` on `node:path` `win32` and `posix`.**

- [ ] **Step 4: Replace each inline choice of `win32` or `posix` in the files above with `PathRules.for(...)`.** `shared/paths.ts:norm` and `instances/folders.ts:sameDir` read the host. Until Task 2, they use `PathRules.for(process.platform)` with a `TODO(Task 2)` comment. In `sessions/files.ts`, the rules are looked up inside each function, not at import time.

- [ ] **Step 5: Run the tests**

Run: `bun test server && bun run typecheck && bun run lint:source`
Expected: PASS, with no failure that the Task 0 baseline did not have.

- [ ] **Step 6: Add `server/test/shared/PathRules.test.ts` to the CI `windows` test list.** Then commit.

```bash
git add server/src/shared/PathRules.ts server/test/shared/PathRules.test.ts server/src/shared/paths.ts server/src/instances/folders.ts server/src/sessions/touched.ts server/src/sessions/api/session.ts server/src/sessions/PinnedRoot.ts server/src/sessions/files.ts server/src/config/Tbl.ts .github/workflows/ci.yml
git commit -m "refactor(shared): path rules by platform name"
```

### Task 2: Host facts and private files

**Files:**
- Create: `server/src/shared/HostPlatform.ts`
- Test: `server/test/shared/HostPlatform.test.ts`
- Modify: `server/src/hosts/HostRegistry.ts:242-247`
- Modify: `server/src/updates/UpdateHistory.ts:128-129`
- Modify: `server/src/updates/UpdateRecord.ts:120-121`
- Modify: `server/src/shared/atomicwrite.ts:6`
- Modify: `server/src/config/file.ts:35-38`
- Modify: `server/src/ssh/api/node.ts:209-210`: the default host key file
- Modify: `server/src/sessions/SessionCatalog.ts:79`
- Modify: the two `TODO(Task 2)` places from Task 1

**Interfaces:**
- Consumes: `PathRules` (Task 1)
- Produces:

```ts
export interface HostFacts {
  /** The value that a node reports as `platform`. */
  readonly name: NodeJS.Platform;
  /** POSIX permission bits exist. False on win32: chmod and mode checks are skipped. */
  readonly fileModes: boolean;
  /** /proc exists. True on linux only. */
  readonly procfs: boolean;
  /** The real path of an open file descriptor, read from /proc/self/fd. Undefined without procfs. */
  readonly fdPath?: (fd: number) => Promise<string>;
  /** The machine-wide Claude Code settings file. Set on linux only. */
  readonly managedSettingsPath?: string;
  /** The public Ed25519 host key of sshd on this machine. */
  readonly sshHostKeyFile: string;
}
export class HostPlatform implements HostFacts {
  static of(name: NodeJS.Platform): HostPlatform;
  /** The platform of this process. The only read of `process.platform` in shared code. */
  static current(): HostPlatform;
  readonly paths: PathRules;
  /** A copy with some facts replaced. For tests. */
  with(overrides: Partial<HostFacts>): HostPlatform;
  /** mkdir with mode 0o700, then chmod 0o700 if it made the folder and fileModes is true. */
  makePrivateDir(dir: string): Promise<void>;
  /** chmod if fileModes is true, else nothing. */
  chmod(path: string, mode: number): Promise<void>;
  /** If fileModes is true and the mode has a group or other bit, throws "<file> must not be accessible by group or others (chmod 600)". */
  assertOwnerOnly(file: string): void;
}
```

Values:
- `linux`: `fileModes` true, `procfs` true, `fdPath` reads `/proc/self/fd/<fd>`. `managedSettingsPath` is `MANAGED_PATH_LINUX`, moved from `sessions/ClaudeSettings.ts`. `sshHostKeyFile` is `/etc/ssh/ssh_host_ed25519_key.pub`.
- `win32`: `fileModes` false, `procfs` false, no `fdPath`, no `managedSettingsPath`. `sshHostKeyFile` is `C:\ProgramData\ssh\ssh_host_ed25519_key.pub`.
- Any other name: like `linux`, but with `procfs` false, no `fdPath` and no `managedSettingsPath`.

- [ ] **Step 1: Write the failing tests**

```ts
test("linux has procfs and the fd lookup", () => {
  const host = HostPlatform.of("linux");
  expect([host.fileModes, host.procfs, host.paths.family]).toEqual([true, true, "posix"]);
  expect(host.fdPath).toBeDefined();
});
test("win32 has no file modes and no procfs", () => {
  const host = HostPlatform.of("win32");
  expect([host.fileModes, host.procfs, host.fdPath, host.managedSettingsPath]).toEqual([false, false, undefined, undefined]);
  expect(host.paths.family).toBe("win32");
});
test("darwin keeps file modes and has no procfs", () => {
  const host = HostPlatform.of("darwin");
  expect([host.fileModes, host.procfs, host.fdPath]).toEqual([true, false, undefined]);
});
test("assertOwnerOnly refuses a 0644 file on linux and accepts it on win32", () => {
  // a temporary file with mode 0o644
});
test("makePrivateDir makes a 0700 folder on linux", async () => {
  // a temporary folder
});
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/shared/HostPlatform.test.ts`
Expected: FAIL. The module does not exist.

- [ ] **Step 3: Implement `HostPlatform`.** Cache one instance per name.

- [ ] **Step 4: Replace each `process.platform !== "win32"` before a chmod or a mode check in the files above with the methods.** `ssh/api/node.ts` reads `HostPlatform.current().sshHostKeyFile`. `SessionCatalog` defaults to `HostPlatform.current().name`. Remove the `TODO(Task 2)` comments.

- [ ] **Step 5: Run the tests**

Run: `bun test server && bun run typecheck && bun run lint:source`
Expected: PASS, with no new failure.

- [ ] **Step 6: Commit**

```bash
git add server/src/shared/HostPlatform.ts server/test/shared/HostPlatform.test.ts server/src/hosts/HostRegistry.ts server/src/updates/UpdateHistory.ts server/src/updates/UpdateRecord.ts server/src/shared/atomicwrite.ts server/src/config/file.ts server/src/ssh/api/node.ts server/src/sessions/SessionCatalog.ts server/src/sessions/ClaudeSettings.ts server/src/shared/paths.ts server/src/instances/folders.ts
git commit -m "refactor(shared): host facts and private file methods"
```

### Task 3: Procfs checks ask the host

**Files:**
- Modify: `server/src/shared/safefile.ts:66-76`
- Modify: `server/src/sessions/files.ts:200-210` and `:332`
- Modify: `server/src/sessions/SettingsFile.ts:181-187`
- Modify: `server/src/sessions/ClaudeSettings.ts:84-90`
- Modify: `server/src/sessions/live.ts:211`
- Modify: `server/src/sessions/nudge.ts:117-125`
- Test: the test file of each source file above, under `server/test/` with the same path

**Interfaces:**
- Consumes: `HostPlatform` (Task 2)
- Produces: an optional `host?: HostPlatform` on the options object that each function already takes. For the open and list functions of `sessions/files.ts`, it goes on the existing hooks object. The existing `platform?: NodeJS.Platform` options of `ClaudeSettings` and `nudge` stay and map through `HostPlatform.of(platform)`.

Rules:
- Each `process.platform === "linux"` before `/proc/self/fd` becomes `if (host.fdPath)`. The code then calls `host.fdPath(fd)`.
- `SettingsFile.ts` keeps its `verifyPath` hook. Its default becomes `host.fdPath`.
- If `host.fdPath` exists, the list function of `files.ts` uses the fd lister.
- If `host.procfs` is true, `live.ts` uses `linuxProc`.
- If `host.procfs` is false, `nudge` returns `unsupported`.
- If `host.managedSettingsPath` exists, `ClaudeSettings` reads that file.

- [ ] **Step 1: Write the failing tests.** Do this for four places: `safefile`, the open of `files.ts`, the list of `files.ts`, and `SettingsFile`.
  - Pass `HostPlatform.of("linux").with({ fdPath: recorder })`. Assert that the recorder got the fd of the opened file.
  - Pass a host whose `fdPath` returns another path. Assert the refusal.
  - The refusal of `safefile` is `{ kind: "invalid", reason: "it is not at the expected place" }`.
  - The refusal of `files.ts` is a `PathError` with status 403.
  - The refusal of `SettingsFile` is a thrown `not at the expected place`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/shared/safefile.test.ts server/test/sessions/files.test.ts server/test/sessions/SettingsFile.test.ts`
Expected: FAIL. The functions do not read `host` yet.

- [ ] **Step 3: Implement the rules above.**

- [ ] **Step 4: Run the tests**

Run: `bun test server && bun run typecheck && bun run lint:source`
Expected: PASS. Then run `git grep -n 'process.platform' -- server/src/shared/safefile.ts server/src/sessions`. Expected: the output shows `sessions/api/session.ts` at most. Task 4 removes it.

- [ ] **Step 5: Commit**

```bash
git add server/src/shared/safefile.ts server/src/sessions/files.ts server/src/sessions/SettingsFile.ts server/src/sessions/ClaudeSettings.ts server/src/sessions/live.ts server/src/sessions/nudge.ts <each test file changed>
git commit -m "refactor(sessions): procfs checks ask the host facts"
```

### Task 4: Background sessions by platform class

**Files:**
- Create: `server/src/sessions/background/LinuxBackground.ts`
- Create: `server/src/win/WinBackground.ts`
- Modify: `server/src/sessions/background/types.ts`
- Modify: `server/src/sessions/api/session.ts:203-260`: `backgroundPieces`, and the `win/background` import
- Modify: `server/src/sessions/index.ts`: export the types that `win/WinBackground.ts` needs
- Modify: `server/src/instances/InstanceService.ts:111-114`: remove `backgroundRunner` and `backgroundOwner` from `Instances`
- Modify: `server/src/win/WinInstances.ts`: keep both methods, without `implements` of the removed members
- Modify: `server/src/app.ts`: `InstanceApiDeps`, `createNodeApp` and `createApp` take `background?: BackgroundPlatform`
- Modify: `server/src/nodemain.ts`, `server/src/hubmain.ts`, `server/src/index.win.ts`
- Test: `server/test/sessions/background/LinuxBackground.test.ts`, `server/test/win/WinBackground.test.ts`, `server/test/sessions/api/session.test.ts`

**Interfaces:**
- Consumes: `HostPlatform` (Task 2)
- Produces:

```ts
// sessions/background/types.ts
export interface BackgroundTarget {
  home: string;
  user?: string;
  claudeBin: string;
  identity?: Identity;
}
export interface BackgroundCommon {
  findProcess: () => Promise<LiveProcess | undefined>;
  stillLive: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  run: Runner;
}
export interface BackgroundPieces {
  run: ClaudeRun;
  stopPid: (proc: LiveProcess) => Promise<StopResult>;
  ensureDaemon?: () => Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>;
  ownDaemonFails: boolean;
}
export interface BackgroundPlatform {
  /** The pieces for one session, or undefined if this host cannot run it. Undefined gives 501. */
  pieces(target: BackgroundTarget, instances: Instances, common: BackgroundCommon): BackgroundPieces | undefined;
}

// sessions/background/LinuxBackground.ts
export class LinuxBackground implements BackgroundPlatform {}
// Today's linux branch: needs target.identity and instances.ensureDaemon, else undefined.

// win/WinBackground.ts
export class WinBackground implements BackgroundPlatform {
  constructor(deps: { runner: () => ClaudeRun; owner: () => string | undefined });
}
// Today's win32 branch. If `runner()` throws, `pieces` returns undefined.
```

Wiring:
- `sessionApi` gets `background?: BackgroundPlatform` and passes `findProcess` and `lockKey` as today.
- If `HostPlatform.current().procfs` is true, `nodemain.ts` and `hubmain.ts` pass `new LinuxBackground()`. Otherwise they pass nothing, and the routes answer 501 as today.
- `NodeDeps.background` lets `index.win.ts` pass `new WinBackground({ runner: () => instances.backgroundRunner(), owner: () => instances.backgroundOwner() })`.

- [ ] **Step 1: Move the tests.** The win32 background cases of `session.test.ts` move to `WinBackground.test.ts` and inject `WinBackground`. The assertions stay the same.

- [ ] **Step 2: Write the failing tests.** In `session.test.ts`, a session API with no `background` answers `POST /:sid/background` with 501 and the message `Background sessions are not available on this host.`. In `LinuxBackground.test.ts`, `pieces` returns undefined for a target with no identity.

- [ ] **Step 3: Run the tests and see them fail**

Run: `bun test server/test/sessions server/test/win/WinBackground.test.ts`
Expected: FAIL. The classes do not exist.

- [ ] **Step 4: Implement the interfaces above.** `sessions/api/session.ts` no longer imports `win/background` or `background/linux`.

- [ ] **Step 5: Run the checks**

Run: `bun test server && bun run typecheck && bun run lint:source && bun run build:win`
Expected: PASS, with no new failure.

- [ ] **Step 6: Add `server/test/win/WinBackground.test.ts` to the CI `windows` list.** Then commit.

```bash
git add server/src/sessions/background/LinuxBackground.ts server/src/win/WinBackground.ts server/src/sessions/background/types.ts server/src/sessions/api/session.ts server/src/sessions/index.ts server/src/instances/InstanceService.ts server/src/win/WinInstances.ts server/src/app.ts server/src/nodemain.ts server/src/hubmain.ts server/src/index.win.ts server/test/sessions/background/LinuxBackground.test.ts server/test/win/WinBackground.test.ts server/test/sessions/api/session.test.ts .github/workflows/ci.yml
git commit -m "refactor(sessions): background sessions by platform class"
```

### Task 5: The wiring builds the grant platform

**Files:**
- Modify: `server/src/ssh/node/types.ts`: `SshNodeOptions.windows` becomes `grantPlatform`
- Modify: `server/src/ssh/api/node.ts:110-125`: remove the choice and the imports of both platform classes
- Modify: `server/src/ssh/node/wiring.ts`: build `LinuxGrantPlatform` in `createNodeSsh` and `WindowsGrantPlatform` in `createWindowsSsh`
- Test: `server/test/ssh/api/node.test.ts` and the wiring tests

**Interfaces:**
- Produces:

```ts
export interface SshNodeOptions {
  // the other fields stay
  /** The platform part of the grants. The wiring builds it. */
  grantPlatform: GrantPlatform;
}
```

The constructor arguments of `LinuxGrantPlatform` and `WindowsGrantPlatform` stay the same. The values that `api/node.ts` gave them now come from the wiring.

- [ ] **Step 1: Change the tests that build `SshNodeOptions`.** They pass a `grantPlatform`. Use `LinuxGrantPlatform` or `WindowsGrantPlatform` with the values of today.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/ssh`
Expected: FAIL. `grantPlatform` is not read yet.

- [ ] **Step 3: Implement.** After it, `git grep -n 'GrantPlatform' -- server/src/ssh/api` prints only type imports of `GrantPlatform`.

- [ ] **Step 4: Run the checks**

Run: `bun test server && bun run typecheck && bun run lint:source && bun run build:win`
Expected: PASS, with no new failure.

- [ ] **Step 5: Commit**

```bash
git add server/src/ssh/node/types.ts server/src/ssh/api/node.ts server/src/ssh/node/wiring.ts <each test file changed>
git commit -m "refactor(ssh): the wiring builds the grant platform"
```

### Task 6: The entry point picks the SSH wiring

**Files:**
- Create: `server/src/ssh/node/winwiring.ts`: `createWindowsSsh` and `CLIENT_CACHE_MS`, moved from `wiring.ts`
- Create: `server/src/ssh/node/syncing.ts`: the `CHANGING` set and the instance proxy that both wirings use
- Modify: `server/src/ssh/node/wiring.ts`: Linux only. Remove `platform`, `bridge` and the `win*` options.
- Modify: `server/src/ssh/node/skill.ts:76-77`: remove the unused `platform` option
- Modify: `server/src/instances/settings.ts:124-127`: `settingsHelpFor`
- Modify: `server/src/app.ts:307`
- Modify: `server/src/nodemain.ts`: `NodeDeps`
- Modify: `server/src/hubmain.ts:71-72` and `:300`
- Modify: `server/src/index.win.ts`
- Rename: `server/test/ssh/node/wiring.win.test.ts` to `server/test/ssh/node/winwiring.win.test.ts`
- Test: `server/test/ssh/node/wiring.test.ts`, `server/test/ssh/api/local.test.ts`, `server/test/ssh/node/skill.test.ts`, `server/test/instances/settings.test.ts`, `server/test/app.node.test.ts`

**Interfaces:**
- Consumes: `grantPlatform` (Task 5)
- Produces:

```ts
// wiring.ts
export interface NodeSsh {
  // the other fields stay
  /** Whether SSH requests work now. The settings help follows it. Required. */
  sshUsable: () => Promise<boolean>;
}
export type NodeSshFactory = (options: NodeSshOptions) => NodeSsh;
export function createNodeSsh(options: NodeSshOptions): NodeSsh; // Linux. sshUsable always resolves true.

// winwiring.ts
export interface WindowsSshOptions extends NodeSshOptions {
  bridge: WinSshBridge;
  winClient?: () => Promise<SshClientCheck>;
  winSid?: () => string;
  winIcacls?: RunIcacls;
  winTransports?: { control: () => AgentTransport; agent: (grantId: string) => AgentTransport };
  winEnabled?: boolean;
}
export function createWindowsSsh(options: WindowsSshOptions): NodeSsh;
// If winEnabled is false, it returns the managed-only result that wiring.ts returns today for a win32 node without a bridge.

// instances/settings.ts
export function settingsHelpFor(sshUsable: boolean): SettingsHelp;
// It hides the sshRequests setting if sshUsable is false.

// nodemain.ts NodeDeps
// Removed: platform, winSshBridge, winSsh. Added: ssh?: NodeSshFactory, with createNodeSsh as the default.
// index.win.ts passes (options) => createWindowsSsh({ ...options, bridge: sshBridge, dir: join(stateDir, "ssh") }).
// hubmain.ts: the platform option is removed. A Windows machine cannot be a hub, so the local host always uses createNodeSsh.
```

- [ ] **Step 1: Move and delete tests.** Rename `wiring.win.test.ts` to `winwiring.win.test.ts` and call `createWindowsSsh`. Move the win32 cases of `wiring.test.ts` and `app.node.test.ts` that use `platform`, `winSshBridge` or `winSsh` to the factory. In `ssh/api/local.test.ts`, delete the cases that build a win32 hub. The configuration parser refuses a Windows hub. Name each deleted test in the commit message.

- [ ] **Step 2: Write the failing tests**

```ts
// instances/settings.test.ts
test("the help offers sshRequests when SSH works", () => {
  expect(settingsHelpFor(true).settings.some((setting) => setting.key === "sshRequests")).toBe(true);
});
test("the help hides sshRequests when SSH does not work", () => {
  expect(settingsHelpFor(false).settings.some((setting) => setting.key === "sshRequests")).toBe(false);
});
// ssh/node/wiring.test.ts
test("a Linux node always reports SSH as usable", async () => {
  // createNodeSsh with a temporary dir and a fake deploySkill, before start()
  expect(await ssh.sshUsable()).toBe(true);
});
```

- [ ] **Step 3: Run the tests and see them fail**

Run: `bun test server/test/instances/settings.test.ts server/test/ssh/node`
Expected: FAIL. The new signatures do not exist.

- [ ] **Step 4: Implement the interfaces above.** `wiring.ts` no longer imports a `win/` file. Update the header comment of `index.win.ts`, Exception 1 in `eslint.config.js` and the `win/` paragraph of `server/CLAUDE.md`. They must name `winwiring.ts` and `WindowsGrantPlatform.ts` as the importers of `win/`, and say that only `index.win.ts` imports `winwiring.ts`.

- [ ] **Step 5: Run the checks**

Run: `bun test server && bun run typecheck && bun run lint:source && bun run build && bun run build:win`
Expected: PASS, with no new failure.

- [ ] **Step 6: Update the CI `windows` list for the renamed test.** Then commit.

```bash
git add server/src/ssh/node/winwiring.ts server/src/ssh/node/syncing.ts server/src/ssh/node/wiring.ts server/src/ssh/node/skill.ts server/src/instances/settings.ts server/src/app.ts server/src/nodemain.ts server/src/hubmain.ts server/src/index.win.ts eslint.config.js server/CLAUDE.md .github/workflows/ci.yml <each test file changed, moved or deleted>
git commit -m "refactor(ssh): the entry point picks the SSH wiring"
```

### Task 7: Client lookup

**Files:**
- Create: `server/src/win/clients.ts`
- Modify: `server/src/updates/installs.ts`. Remove `WIN_REG_KEY`, `WIN_REG_VALUE`, `regQuery` and `readWindows`. Remove the win branches of `parse` and `validEntry`.
- Modify: `server/src/updates/realupdate.ts`. Remove `makeRegQuery`, `parseRegQuery`, `RegistryFs.regQuery` and `RegistryFs.platform`. Remove the `win32` line in `trustedClientCheck`.
- Modify: `server/src/updates/serviceupdate.ts`. Remove `FindClientsInput.platform`, `programFiles` and the win branch of `findClients`. Change `createClientVersions`.
- Modify: `server/src/updates/index.ts`: export the types that `win/clients.ts` needs
- Modify: `server/src/win/update.ts:375-385`: `realWinUpdateEnv`
- Modify: `server/src/nodemain.ts` and `server/src/index.win.ts`
- Test: create `server/test/win/clients.test.ts`. Move the `platform: "win32"` cases of `server/test/updates/installs.test.ts`, `realupdate.test.ts` and `serviceupdate.test.ts` into it.

**Interfaces:**
- Produces:

```ts
// updates/serviceupdate.ts
export type ClientLookup = () => string[];
export function createClientVersions(
  env: Pick<UpdateEnv, "run" | "runAsync">,
  options: { clients: ClientLookup; ttlMs?: number; now?: () => number },
): ClientVersionsLookup & { reset: () => void };

// win/clients.ts
export const WIN_REG_KEY = "HKLM\\SOFTWARE\\claude-rc";
export const WIN_REG_VALUE = "Client";
export function parseRegQuery(code: number | null | undefined, stdout: string, stderr: string, value: string): RegQueryResult;
export function makeRegQuery(env: Record<string, string | undefined>): (key: string, value: string) => RegQueryResult;
export function readWindowsRegistered(regQuery: (key: string, value: string) => RegQueryResult, log?: (line: string) => void): string[];
export function findWindowsClients(input: {
  pathEnv: string;
  programFiles?: string;
  registered: string[];
  exists(path: string): boolean;
  realpath(path: string): string;
}): string[];
export function windowsClientLookup(env?: Record<string, string | undefined>): ClientLookup;

// nodemain.ts NodeDeps: clientVersions?: ClientVersionsLookup.
// startNode calls realUpdateEnv(cfg) only if deps.update or deps.clientVersions is missing.
// realWinUpdateEnv uses windowsClientLookup() for clients. index.win.ts passes clientVersions built with it.
```

- [ ] **Step 1: Move the tests.** Rewrite each moved case to call the `win/clients.ts` functions. The assertions stay the same. Delete the originals.

- [ ] **Step 2: Add the Review Focus test**

```ts
test("the registry entry comes first and a case variant is listed once", () => {
  const found = findWindowsClients({
    pathEnv: "C:\\Tools;C:\\Bin",
    programFiles: "C:\\Program Files",
    registered: ["C:\\Program Files\\claude-rc\\bin\\claude-rc.exe"],
    exists: (path) => ["C:\\Program Files\\claude-rc\\bin\\claude-rc.exe", "C:\\Bin\\claude-rc.exe"].includes(path),
    realpath: (path) => (path.startsWith("C:\\Program") ? "c:\\program files\\claude-rc\\bin\\claude-rc.exe" : path),
  });
  expect(found).toEqual(["c:\\program files\\claude-rc\\bin\\claude-rc.exe", "C:\\Bin\\claude-rc.exe"]);
});
```

- [ ] **Step 3: Run the tests and see them fail**

Run: `bun test server/test/win/clients.test.ts`
Expected: FAIL. The module does not exist.

- [ ] **Step 4: Implement the move.** The POSIX code of the three update files stays as it is.

- [ ] **Step 5: Run the checks**

Run: `bun test server && bun run typecheck && bun run lint:source && bun run build && bun run build:win && grep -a -c 'reg.exe' dist/claude-rc-launcher`
Expected: every command passes, and the count is 0.

- [ ] **Step 6: Add `server/test/win/clients.test.ts` to the CI `windows` list.** Then commit.

```bash
git add server/src/win/clients.ts server/src/updates/installs.ts server/src/updates/realupdate.ts server/src/updates/serviceupdate.ts server/src/updates/index.ts server/src/win/update.ts server/src/nodemain.ts server/src/index.win.ts server/test/win/clients.test.ts server/test/updates/installs.test.ts server/test/updates/realupdate.test.ts server/test/updates/serviceupdate.test.ts .github/workflows/ci.yml
git commit -m "refactor(updates): the Windows client lookup moves to win/"
```

### Task 8: Configuration defaults

**Files:**
- Create: `server/src/win/config.ts`
- Modify: `server/src/config/parse.ts:290-420`: `windowsDataDir`, `parseNode`, `ParseOptions` and `parseConfig`
- Modify: `server/src/config/file.ts`: `loadConfigFile` passes the options on
- Modify: `server/src/config/index.ts`: export `ConfigDefaults`
- Modify: `server/src/index.win.ts`
- Test: `server/test/config/parse.win.test.ts`, `server/test/config/parse.test.ts`

**Interfaces:**
- Produces:

```ts
// config/parse.ts
export interface ConfigDefaults {
  /** The name in error messages, for example "Windows". */
  readonly name: string;
  readonly mode: "hub" | "node";
  readonly hubAllowed: boolean;
  /** [instance] keys that are an error on this platform. */
  readonly refusedInstanceKeys: readonly string[];
  readonly stateDir: string;
  serviceUser(): string;
  serviceHome(user: string): string;
  claudeBin(home: string): string;
  /** The systemd values. Undefined: unitDir and servicePath are "", scope is "system" and sshAuthSock is undefined. */
  readonly systemd?: {
    unitDir(scope: "system" | "user", home: string): string;
    servicePath(home: string): string;
  };
}
export const LINUX_CONFIG_DEFAULTS: ConfigDefaults;
export interface ParseOptions {
  defaults?: ConfigDefaults; // default LINUX_CONFIG_DEFAULTS
}

// win/config.ts
export const windowsDataDir: () => string; // moved from config/parse.ts, unchanged
export const WINDOWS_CONFIG_DEFAULTS: ConfigDefaults;
// name "Windows", mode "node", hubAllowed false, no systemd,
// refusedInstanceKeys ["scope", "unit_dir", "service_path", "ssh_auth_sock"]
```

The two messages are built from `name`: `mode must be "node": a ${name} machine runs as a node only` and `instance.${key} is not supported on ${name}`.

- [ ] **Step 1: Update the tests.** In `parse.win.test.ts`, replace each `{ windows: true }` with `{ defaults: WINDOWS_CONFIG_DEFAULTS }`. The assertions stay the same.

- [ ] **Step 2: Write the failing test** in `parse.test.ts`. Parse a Linux node file with `instance.scope = "user"` and `service_user = "kim"`, and pass `{ defaults: LINUX_CONFIG_DEFAULTS }`. Expect `unitDir` to be `/home/kim/.config/systemd/user`. Expect `servicePath` to start with `/home/kim/.local/bin:`.

- [ ] **Step 3: Run the tests and see them fail**

Run: `bun test server/test/config`
Expected: FAIL. The two constants do not exist.

- [ ] **Step 4: Implement the defaults.** `config/parse.ts` has no `windows` branch left. `index.win.ts` passes `{ defaults: WINDOWS_CONFIG_DEFAULTS }` and imports `windowsDataDir` from `./win/config`.

- [ ] **Step 5: Run the checks**

Run: `bun test server && bun run typecheck && bun run lint:source && bun run build:win && git grep -n -i 'windows' -- server/src/config`
Expected: every command passes. The last one prints nothing.

- [ ] **Step 6: Commit**

```bash
git add server/src/win/config.ts server/src/config/parse.ts server/src/config/file.ts server/src/config/index.ts server/src/index.win.ts server/test/config/parse.win.test.ts server/test/config/parse.test.ts
git commit -m "refactor(config): each entry point supplies its defaults"
```

### Task 9: Guards

**Files:**
- Create: `server/test/platform-boundary.test.ts`
- Modify: `eslint.config.js`
- Modify: `server/test/eslint-layout.test.ts`
- Modify: `.github/workflows/ci.yml`
- Modify: `server/CLAUDE.md`: one short paragraph on the two guards
- Modify: any file that the new lint rule flags

**Interfaces:**
- Consumes: everything above.

Guards:
1. `platform-boundary.test.ts` starts at `server/src/index.ts` and follows each relative value import and re-export. It skips `import type` and `export type`. If it reaches a file under `server/src/win/`, it fails. If it reaches a file named `winwiring.ts` or `Windows*.ts`, it fails. The failure names the import chain.
2. ESLint `no-restricted-properties` on `process.platform`, for `server/src/**/*.ts`. Allowed files: `COMPOSITION_ROOT`, `server/src/shared/HostPlatform.ts` and `server/src/win/**`. Message: "Read the platform through shared/HostPlatform.ts or shared/PathRules.ts."
3. ESLint `no-restricted-imports` of the names `win32` and `posix` from `node:path`, and `no-restricted-properties` of `path.win32` and `path.posix`. Allowed files: `server/src/shared/PathRules.ts` and `server/src/win/**`. Message: "Use PathRules."
4. A CI step runs after `bun run build`. If the Linux binary contains `reg.exe` or a marker string from `win/pipe.ts`, the step fails. Pick the marker with `git grep`, so that it appears only in `win/` files.

- [ ] **Step 1: Write the boundary test.** Run it.

Run: `bun test server/test/platform-boundary.test.ts`
Expected: PASS. If it fails, the chain it prints is a leak that an earlier task missed. Fix the leak in this task.

- [ ] **Step 2: Add lint rules 2 and 3.** Add cases to `eslint-layout.test.ts` for each rule. A feature file gets an error. An allowed file gets none.

- [ ] **Step 3: Run the lint**

Run: `bun run lint:source`
Expected: errors only in files that the earlier tasks did not cover. Fix each one with `HostPlatform` or `PathRules`. A known candidate is `updates/realupdate.ts:233`, which becomes `HostPlatform.current().name`. If a place cannot use the interfaces, record a ruling in the ledger. Do not add a disable comment.

- [ ] **Step 4: Add guard 4 to `.github/workflows/ci.yml`.** Run the same command locally after `bun run build`.

- [ ] **Step 5: Run every check**

Run: `bun run typecheck && bun run lint:source && bun run test && bun run build && bun run build:win`
Expected: PASS, with no failure that the Task 0 baseline did not have. Run the CI `windows` test list too, and compare it with Task 0.

- [ ] **Step 6: Commit**

```bash
git add server/test/platform-boundary.test.ts eslint.config.js server/test/eslint-layout.test.ts .github/workflows/ci.yml server/CLAUDE.md <each file fixed in step 3>
git commit -m "chore(lint): guard the platform boundary"
```
