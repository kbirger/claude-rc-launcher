# Handover: spike for background sessions on a Windows node

Date: 2026-11-28. Branch: `spike/windows-background-sessions`, made from `main` at commit `040a5d2`.
You work on the Windows node itself. Its host id is `win`, and its machine name is KIRSTATION4.

## Goal

This is a research spike. You write no product code. You answer the questions in "The checks" by tests on the real machine. You write the answers into the findings file, commit them, and push this branch.

The findings file is `docs/superpowers/handover/2026-11-28-windows-background-sessions-findings.md`. Make it at the start. Use the layout in "How to report".

## Why the spike exists

The launcher gets a new web action: "Start in background with Remote Control". It starts a session as a Claude Code background session, with Remote Control on. Then the owner can reach the session from claude.ai or the Claude app. The design for Linux is done and tested. Windows is not tested at all. Your results decide whether Windows gets the feature and how.

The node runs this command for a session, as the instance user, in the session's folder:

```
claude --bg --remote-control --resume <session id>
```

The Claude Code daemon (the "supervisor") runs every background session. The command only asks the daemon to start the session, and then it exits.

## What is known on Linux

These facts are from tests with Claude Code 2.1.332 on a Linux node. Do not assume that they hold on Windows. Test each one that a check names.

- With no prompt, the resume starts the session idle. The output has `backgrounded · <short id>` and `idle - send a prompt to start` (with a dash character). The short id is the first 8 characters of the session id.
- A session that already has a background job keeps its saved options. Any flag then starts a copy with a new id, and the output says `started a copy as`. After `claude rm <short id>`, the flags apply in place.
- `claude stop <short id>` archives the claude.ai session record. A later resume or `claude respawn <short id>` brings it back with the same URL and history.
- A session takes its environment (PATH and HOME) from the daemon, not from the command that started it.
- A daemon that `claude --bg` starts on demand runs in the process tree of the caller. If the caller's service stops, the daemon and its sessions die with it.
- `claude daemon run` keeps the daemon in the foreground. It did not exit in 15 minutes with no session. A foreground daemon makes an on-demand daemon hand over. The log says `asking it to yield to origin=foreground`.
- If the daemon dies but its sessions stay alive, the sessions keep Remote Control. A new daemon takes them back, and its log says `bg adopt: adopted=1`.
- If the sessions die too, a new daemon does not restart them (`dead=1`). `claude respawn <short id>` restarts one.
- `claude daemon install` and the daemon's own Remote Control servers are not available in this version.

## What is known on Windows

- The agent runs as the WinSW service `claude-rc-launcher`, as the named user account. Every instance runs as that account. See `deploy/windows/claude-rc-launcher.xml`.
- The children of the agent die with it. This was tested for the self-update (see `docs/superpowers/specs/2026-11-08-windows-node-notes.md`).
- At a stop, WinSW ends the whole process tree of the service, after `stoptimeout`.
- Claude Code keeps folder trust in `%USERPROFILE%\.claude.json`, with forward slashes and the exact case of the path.
- The Claude Code binary has Windows paths for the daemon (`\\.\pipe\cc-daemon-*`). This suggests that the daemon is built for Windows.

## Rules from the owner

- Ask for an explicit yes before each restart of the `claude-rc-launcher` service, and before you install or remove a service. A yes for one step does not cover the next step.
- The owner allows one kind of push without asking: commits of the findings file to this branch, pushed with `git push -u origin spike/windows-background-sessions`. Ask before any other push.
- Write no product code. Change no file outside `docs/superpowers/handover/`.
- Stage files by name. Do not commit a `.claude/` folder.
- Write docs in plain English. Use at most 20 words in a step and 25 in a description. Use no contractions, no semicolons and no em-dashes. A hook checks every docs file after each edit.
- Never kill processes by a name pattern. That can kill your own shell. Kill only a pid that you looked up.
- Never run `claude respawn --all` or `claude daemon stop` while the owner has live background agents. Run `claude agents --json --all` first and look at each `pid`.
- Use a scratch folder for every test session, for example `C:\Users\kir\rc-bg-spike`. Never use a real project folder.
- Clean up at the end of each check. Run `claude stop <short id>` and then `claude rm <short id>` for each test session.

## Before you start

1. Find the Claude Code program with `Get-Command claude`, and write its path and `claude --version` in the findings.
2. Make the scratch folder. Run `claude` in it once and accept the trust question. Then exit.
3. Remove the inherited Claude Code variables for every test command. Your own session sets variables such as `CLAUDE_CODE_CHILD_SESSION`. Claude Code then saves no transcript, and the tests mean nothing. Start each test command in a clean child shell:

```powershell
pwsh -NoProfile -Command {
  Get-ChildItem Env: | Where-Object Name -like 'CLAUDE*' | Remove-Item
  Set-Location C:\Users\kir\rc-bg-spike
  claude --version
}
```

Run this from PowerShell, because a script block does not work from Git Bash. If `pwsh` is not installed, use `powershell.exe` with the same script block.

4. To make a plain test session, run `claude -p --session-id <new uuid> "Reply with the single word SEED. Do not call any tools."` in the clean shell. Make the uuid with `[guid]::NewGuid()`.

## The checks

Do them in this order. Each check says what to record. If a check fails, record the failure and go on to the next check when it does not depend on the failed one.

### W1: background resume with Remote Control

1. Make a plain test session.
2. Run `claude --bg --remote-control --resume <id>` with no prompt.
3. Record the full output.
4. Run `claude agents --json --all` and `claude daemon status`. Record the entry of the session and the `origin` line.
5. Find the session file in `%USERPROFILE%\.claude\sessions\`. It is `<pid>.json`. Record its fields, but write no token value. Name the fields `kind`, `procStart`, `pidDomain`, `bridgeSessionId` and `status`.
6. Ask the owner to send a message to the session from the Claude app. Record whether the session answered. Read the transcript in `%USERPROFILE%\.claude\projects\` to check.

Expected on Linux: `backgrounded · <short id>`, a `bridgeSessionId`, and an answer.

### W2: process tree of the session

1. Look up the process tree with `Get-CimInstance Win32_Process`. Follow `ParentProcessId` from the session pid up to the root.
2. Record each process in the chain: pid, name and command line. Cut command lines to 120 characters.
3. Record whether the daemon is a child of your shell, of the agent, or of something else.

### W3: survival of an agent restart

This check restarts the node agent. The owner's web UI loses the node for a short time. Ask the owner first.

1. Commit and push your findings first. Your own session probably runs under the agent, so the restart ends your session too.
2. Write down the daemon pid and the session pid in the findings file. Commit and push again.
3. With the session of W1 live, ask the owner to restart the service with `Restart-Service claude-rc-launcher`.
4. The owner then opens your session again from the Claude app. Continue with the next step.
5. Record whether the daemon pid and the session pid are still alive (`Get-Process -Id <pid>`).

If you started the session from a shell inside an instance of the agent, this shows whether an on-demand daemon dies with the agent.

### W4: the daemon in its own WinSW service

This check installs a test service. It needs an administrator and the account password. Ask the owner to do the install steps.

1. Copy the WinSW program of the agent to a scratch folder as `claude-daemon-test.exe`.
2. Write `claude-daemon-test.xml` next to it. Use the id `claude-daemon-test`, the program path from "Before you start", and the arguments `daemon run`. Set `<onfailure action="restart" delay="5 sec"/>`.
3. The owner installs it with `claude-daemon-test.exe install /p` as the user account, then starts it.
4. Run `claude daemon status`. Record `origin`. Expected: `foreground`.
5. Start a new test session in the background, as in W1. Record its process tree, as in W2.
6. Restart only the test service. Record whether the session survived. On Linux this needs `KillMode=process`. Look for a WinSW setting with the same effect, and record what you found and tested.
7. Kill only the daemon pid with `Stop-Process -Id <pid> -Force`. Wait for WinSW to start it again. Record whether the session survived, and look for `bg adopt` in the daemon log (`claude daemon logs`, or `%USERPROFILE%\.claude\daemon.log`).

### W5: respawn after a simulated reboot

1. With a test session in the background, kill the session pid and its host pid. The host is its parent process, often named `claude` with `bg-pty-host` in its command line.
2. Restart the daemon (restart the test service of W4, or let a new on-demand daemon start).
3. Record the `bg adopt` line. Expected on Linux: `dead=1`.
4. Run `claude respawn <short id>`. Record the output and the new pid.
5. Ask the owner to send a message from the Claude app. Record whether the session answered with its history. The URL must be the same as before.

### W6: a process start outside the agent

If W3 shows that an on-demand daemon survives the agent, skip this check. Otherwise do it.

1. From a shell inside the agent's tree, start the daemon through WMI: `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"<claude path>" daemon run' }`.
2. Record the parent process of the new daemon.
3. Commit and push your findings. Then ask the owner to restart the agent service, as in W3.
4. Record whether the daemon survived.

### W7: process start time and boot time

The node needs both to stop the right process and to tell a reboot from a normal stop.

1. Record `(Get-CimInstance Win32_OperatingSystem).LastBootUpTime`.
2. For a live session, record `(Get-Process -Id <pid>).StartTime`. Compare it with the `procStart` field of the session file. Record whether one can be computed from the other.

## How to report

Make the findings file with this layout:

```markdown
# Findings: background sessions on a Windows node

Date, Claude Code version, program path, WinSW version.

## Summary

| Check | Result | One line |
|---|---|---|
| W1 | pass, fail or not run | ... |

## W1: background resume with Remote Control

Commands that you ran, the trimmed output, the result, and notes.
```

Add one section per check, in the same form. Write `not run` with the reason for a check that you skipped. Write no token, no password and no full environment dump.

After each check:

1. Stage only the findings file: `git add docs/superpowers/handover/2026-11-28-windows-background-sessions-findings.md`.
2. Commit with a message such as `docs(spike): W1 results for background sessions on Windows`.
3. Push with `git push -u origin spike/windows-background-sessions`. Retry up to four times after a network error.

At the end, fill in the summary table. Then list what is left: failed checks, new questions, and cleanup steps for the owner. One such step is the removal of the test service with `claude-daemon-test.exe uninstall`. Commit and push one last time.
