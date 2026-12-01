# Platform Folders Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the small items that the reviews of PR #41 left open, and fix the `windowsDataDir` fallback.

**Architecture:** The branch `refactor/platform-followups` is stacked on `refactor/platform-folders` (PR #41). Each task is a small change with its own test. No task moves a file.

**Tech Stack:** Bun, TypeScript, `bun test`, ESLint flat configuration with the `server-layout` plugin in `scripts/eslint/serverlayout.js`.

**Spec:** No separate spec. The items come from the final review of PR #41 and the owner's choice on 2026-11-30. The plan of PR #41 is `docs/superpowers/plans/2026-11-30-platform-folders.md`. Its design decisions still hold.

## Global Constraints

- Behavior does not change, except where a task says so.
- Error messages and log lines keep their exact text, except where a task says so.
- Tests mirror the source path and add `.test.ts`. A test that needs Windows ends in `.win.test.ts`.
- Tests use temporary folders only. A test never touches the real ProgramData, home, `/etc`, `/run` or `.ssh`.
- Documentation and comments use plain English: no contractions, no semicolons, no em-dashes.
- Commit messages are conventional and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage files by name. Never stage `.claude/`, `.superpowers/` or `.serena/project.yml`.
- Every task ends green on these commands, run from the repository root with `export PATH=$HOME/.bun/bin:$PATH`:
  - `bun run typecheck`
  - `bun run lint:source`
  - `bun test server`
  - `bun run test:win`
  - `bun run build:win`
- Never push, merge or publish without the owner's yes.

## Review Focus

1. A new folder under `server/src/platform/` is refused by the lint from every file outside that folder. Task 1 pins this.
2. A Windows test file that exists but is not in `test:win` makes a test fail. Task 1 pins this.
3. A second call of `driver.updater` throws, so a process never holds two update locks. Task 2 pins this.
4. A Windows node without the `ProgramData` variable keeps its data in `C:\ProgramData\claude-rc-launcher`. Task 3 pins this.
5. The dead fields leave no caller that passes them. Typecheck pins this.

---

### Task 1: The lint rule (i) fails closed, and `test:win` runs every Windows test

**Files:**
- Modify: `scripts/eslint/serverlayout.js`, `server/test/eslint-layout.test.ts`
- Modify: `package.json` (`test:win`), `server/test/platform-boundary.test.ts` or a new `server/test/testwin.test.ts`

**Interfaces:**
- Produces: `platformProblems` reports `platformEntry` for any target under `platform/` that is not `platform/linux`, `platform/windows` or `platform/driver`, from every file outside the target's own folder.

- [ ] **Step 1: Write the failing lint tests** in `eslint-layout.test.ts`:
  - `server/src/sessions/x.ts` importing `../platform/macos` reports `platformEntry`.
  - `server/src/index.ts` importing `./platform/macos` reports `platformEntry`.
  - `server/src/index.ts` importing `./platform` reports `platformEntry`.
  - `server/src/platform/linux/a.ts` importing `../driver` reports nothing.
  - `server/src/nodemain.ts` importing `./platform/driver` reports nothing.
- [ ] **Step 2: Write the failing test of the Windows test list.** It reads `package.json` and lists every file under `server/test/platform/windows/` and every `*.win.test.ts` under `server/test/`. Expect each file to be in `test:win`. Name the test `test:win runs every Windows test`.
- [ ] **Step 3: Run and see both fail.** Run: `bun test server/test/eslint-layout.test.ts` and the new test. Expected: FAIL. The list test names the 8 missing files: `pipe`, `WinSshControl`, `sshclient`, `sshfiles`, `WindowsGrantPlatform`, `background`, `WinInstances.background` and `token.env`.
- [ ] **Step 4: Implement.** Make `platformProblems` fail closed. Add the missing files to `test:win`. Keep the other entries of `test:win` that are not Windows files.
- [ ] **Step 5: Run the Global Constraints checks.** On Linux, a test that needs Windows skips itself. If one of the added files fails on Linux, write its name and output in the report and stop.
- [ ] **Step 6: Commit** with the message `test(server): the platform lint fails closed and test:win runs every Windows test`.

### Task 2: One updater per process at runtime, and the dead code from the moves

**Files:**
- Modify: `server/src/updates/updater.ts`, `server/src/updates/index.ts`, `server/src/platform/linux/index.ts`, `server/src/platform/windows/index.ts`
- Modify: `server/src/ssh/node/types.ts`, `server/src/ssh/api/node.ts`, `server/src/platform/linux/ssh.ts`
- Modify: `server/src/platform/linux/installs.ts`, `server/src/platform/linux/updateenv.ts`
- Test: `server/test/updates/updater.test.ts`, `server/test/platform/linux/index.test.ts`, and the tests that pass the removed fields

**Interfaces:**
- Produces: `oneUpdater(build: (hooks: UpdateHooks) => Updater): (hooks: UpdateHooks) => Updater` in `updates/updater.ts`. The second call throws `Error("the updater of this process exists already")`. Both drivers wrap their `updater` with it.
- Produces: `SshManagedOptions` and `SshManagedRoutes` have no `identityFor` field. `RegistryIo` and `RegistryFs` have no `env` field.
- Produces: the guard errors in `platform/linux/ssh.ts` name `createLinuxSsh` instead of `createNodeSsh`. These texts show only under test.

- [ ] **Step 1: Write the failing tests**
  - `updates/updater.test.ts`: `oneUpdater(build)` calls `build` once with the hooks of the first call, and a second call throws `the updater of this process exists already`.
  - `platform/linux/index.test.ts`: `linuxDriver(cfg).updater(hooks)` twice throws on the second call.
  - If a test asserts the old `createNodeSsh` text, change it to the new text.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Remove the dead fields and every argument that passes them. Keep `registryPath()` as it is.
- [ ] **Step 4: Run the Global Constraints checks.** A test that builds one driver and calls `updater` twice now fails. If one exists, give it its own driver.
- [ ] **Step 5: Commit** with the message `refactor(server): one updater per process at runtime, and remove dead fields`.

### Task 3: The `windowsDataDir` fallback

**Files:**
- Modify: `server/src/platform/windows/config.ts`
- Test: `server/test/platform/windows/config.test.ts` (create). Add it to `test:win`.

**Interfaces:**
- Produces: `windowsDataDir(env: NodeJS.ProcessEnv = process.env): string`.

- [ ] **Step 1: Write the failing tests**
  - `windowsDataDir({})` equals `C:\ProgramData\claude-rc-launcher`.
  - `windowsDataDir({ ProgramData: "D:\\Data" })` equals `D:\Data\claude-rc-launcher`.
- [ ] **Step 2: Run and see the first one fail.** Today the fallback is the plain string `"C:\ProgramData"`, so the value is `C:ProgramData`.
- [ ] **Step 3: Implement.** Escape the backslash. Callers keep calling `windowsDataDir()`.
- [ ] **Step 4: Run the Global Constraints checks.**
- [ ] **Step 5: Commit** with the message `fix(server): the Windows data folder falls back to C:\ProgramData`.
