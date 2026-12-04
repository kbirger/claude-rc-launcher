# Linux sudo, tool model: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Status:** not approved. Do not execute this plan. It was phase 6 of `2026-12-04-windows-sudo-tool.md` until 2026-12-04. It needs the Windows tool plan first (tasks F1, F2 and F3). It also needs one design decision, see "Open design decision". Until then Linux keeps `claude-rc sudo` as today.

**Goal:** A session on a Linux node calls the same MCP tool `sudo` as a session on a Windows node, with a bash script and a reason. `claude-rc sudo` stays for a person at a terminal.

**Architecture:** The tool server `claude-rc mcp` of the Windows plan gets a Linux run step. It runs the unchanged helper through `sudo -n` and collects the output. The helper gets a fixed work folder and reads a script from stdin.

**Spec:** `docs/superpowers/specs/2026-12-04-sudo-tool-design.md`

## Global Constraints

- The Global Constraints of `2026-12-04-windows-sudo-tool.md` apply.
- Linux work folder: `/var/lib/claude-rc-elevate-work`.
- The Linux helper keeps accepting only version 1.

## Open design decision

Spike S0 showed that a background call dies with the session, so the tool server dies while a root process can still run. The root process must not outlive the tool server. The design does not say how. Two candidates:

1. The helper sets `PR_SET_PDEATHSIG` before `exec`. The signal follows the helper's parent, which is `sudo`, so `sudo` must also end when the tool server dies.
2. The helper watches a pipe from the tool server and ends its process group when the pipe closes.

The owner picks one, and the design gets the text, before task L2 starts. The helper is the part with root rights, so this is a change to the trusted code.

## Tasks

### Task L1: Linux helper: work folder and script on stdin

**Files:**
- Modify: `elevate/main.go` (`requestMode`: `Cwd` from `cfg.WorkDir`, `/` when `workDir` is absent, `--script` reads stdin), `elevate/config.go` (`WorkDir` validated as absolute on Linux), `server/src/sudo/node/ElevateInstaller.ts` (writes `workDir` and creates `/var/lib/claude-rc-elevate-work` as root, mode `0755`), `elevate/main_test.go`
- Test: `elevate/main_test.go`, `server/test/sudo/node/ElevateInstaller.test.ts`

**Interfaces:**
- Produces: `request --script` on Linux builds v1 with `argv` = `["/bin/bash", "-c", <stdin>]`, as `claude-rc sudo --script` does today.

- [ ] **Step 1:** Tests: with `workDir` set, `req.Cwd` is that folder (replaces the `req.Cwd != "/"` check in `main_test.go:160`). Without it, `/`. `request --script` with `echo hi` on stdin gives `argv` `["/bin/bash","-c","echo hi"]`. The installer creates the folder and writes the key. A `workDir` that a user can write is refused by `run` through `checkRequestPaths`.
- [ ] **Step 2:** Run `go test ./...` and `bun test server/test/sudo`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): a fixed work folder and scripts on stdin` with a `MANUAL-UPDATE-NODE:` footer if `claude-rc-launcher elevate install` must run again on Linux nodes.

### Task L2: Linux run step of the tool server

**Files:**
- Modify: `cli/src/sudorun.ts` (`LinuxSudoRun`), `cli/src/mcpserver.ts` (choose the run step by platform)
- Test: `cli/test/sudorun.test.ts`

**Interfaces:**
- Produces: `class LinuxSudoRun implements RunStep` runs `sudo -n /usr/local/libexec/claude-rc-elevate run <token>` with stdin ignored and stdout and stderr piped into `OutputCap`. On abort it sends SIGTERM to `sudo`. The root process must not outlive the tool server when the session ends (spike S0: a background call dies with the session). The mechanism is the one that the owner picks in "Open design decision". This task does not start before that. The test below proves it.

- [ ] **Step 1:** Tests with a fake spawn: both streams arrive capped, the exit code returns, abort sends SIGTERM. A real test: kill the tool server with SIGKILL during `sleep 30` run by the helper, and the `sleep` process is gone within 2 seconds.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(cli): the sudo tool on Linux nodes`.

### Task L3: Linux deploys the tool and the new skill

**Files:**
- Modify: `server/src/platform/linux/ssh.ts` (`scheduleSkills` also runs `McpEntry.ensure` for `sudoAccounts`, as the account), `server/src/sudo/node/skill.ts` (Linux text points to the tool, keeps `claude-rc sudo` as the terminal route)
- Test: `server/test/sudo/node/skill.test.ts`, the Linux ssh wiring test

- [ ] **Step 1:** Tests: an account with a sudo instance gets one `ensure` call, with the commands run as that account (as `ensureSkill` runs through `bunRunner`) and the settings write with `ownerUid` = its uid. The Linux skill says to call the `sudo` tool with a bash script, the folder is `/var/lib/claude-rc-elevate-work`, and `claude-rc sudo` is for a person at a terminal.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(sudo): Linux sessions use the sudo tool`.

### Task H2: Linux hand checks

- [ ] On aihub or kirhub: a new session lists the tool, one approved script prints `root` for `id -un` and the work folder for `pwd`, and `claude-rc sudo` still works from a terminal.
