# Findings: background sessions on a Windows node

- Date: 2026-11-28.
- Machine: KIRSTATION4, host id `win`, user `kirstation4\kir`.
- Claude Code: 2.1.332, at `C:\Users\kir\.local\bin\claude.exe`.
- WinSW: 2.12.0.0, at `C:\Program Files\claude-rc-launcher\claude-rc-launcher-svc.exe`.
- PowerShell: 7.6.0 (`pwsh`).
- Last boot: 2026-11-27T11:54:53-05:00.

## Summary

| Check | Result | One line |
|---|---|---|
| W1 | pass | The resume backgrounds the session with Remote Control, and it answers a message from the app. |
| W2 | pass | The daemon is a child of `WmiPrvSE.exe`, outside the agent and outside any job. |
| W3 | pass | The daemon, the pty host and the session survive `Restart-Service claude-rc-launcher`, and the session answers. |
| W4 | not run | In progress. |
| W5 | not run | In progress. |
| W6 | not run | Skipped, because W3 passed. Claude Code already starts the daemon through WMI. |
| W7 | pass | `procStart` is the FILETIME of the process start, equal to `StartTime.ToFileTimeUtc()`. |

## Setup

The spike session itself runs under the agent. Its process chain is as follows:

```
65716 pwsh.exe          (the tool shell of this session)
69280 cmd.exe
68800 claude.exe        --print --sdk-url ... (this session)
57804 claude.exe        remote-control --name claude-rc-launcher --spawn same-dir
32872 claude-rc-launcher.exe
63224 powershell.exe    (claude-rc-launcher-run.ps1)
62224 claude-rc-launcher-svc.exe   (WinSW)
1964  services.exe
```

A daemon was already live at the start. The owner started it on-demand earlier, from a test in another folder.

- Daemon pid 13908, started 2026-11-27T23:55:42-05:00. Its `origin` is `transient`.
- Its parent pid 66904 no longer exists. The daemon is an orphan now.
- It holds one live background session of the owner (`76cab2dc`, pid 57440). The spike does not touch it.

### Scratch folder and trust

The first scratch folder was `C:\Users\kir\rc-bg-spike`. A `-p` session works there without trust. A background resume does not:

```
Workspace not trusted. Run `claude` in C:\Users\kir\rc-bg-spike once and accept the trust prompt, then retry.
exit=1
```

The spike session cannot answer the trust question, and it may not write `.claude.json`. So the tests use a new empty folder, `C:\Users\kir\git\rc-bg-spike`. The owner trusts `C:/Users/kir/git`, and that trust covers the child folder. This also shows that trust of a parent folder covers a background resume.

The node must therefore set trust before it runs `claude --bg`. A background resume never asks the question. It exits with code 1.

## W1: background resume with Remote Control

Commands, in a clean `pwsh -NoProfile` child shell with no `CLAUDE*` variables:

```
claude -p --session-id dd5e5d91-2a71-4ec3-820a-227fabe4a8d4 "Reply with the single word SEED. Do not call any tools."
claude --bg --remote-control --resume dd5e5d91-2a71-4ec3-820a-227fabe4a8d4
```

Full output of the resume, exit code 0:

```
backgrounded · dd5e5d91 (idle — send a prompt to start)
  claude agents             list sessions
  claude attach dd5e5d91    open in this terminal
  claude logs dd5e5d91      show recent output
  claude stop dd5e5d91      stop this session
```

The idle text uses an em-dash character. The handover shows a dash for Linux, but its style rule bans em-dashes. So Linux probably prints the same character. A parser must accept both.

Entry in `claude agents --json --all`:

```json
{ "pid": 69048, "id": "dd5e5d91", "cwd": "C:\\Users\\kir\\git\\rc-bg-spike", "kind": "background",
  "startedAt": 1795883878144, "sessionId": "dd5e5d91-2a71-4ec3-820a-227fabe4a8d4",
  "name": "dd5e5d91", "status": "idle", "state": "blocked" }
```

`claude daemon status`:

```
pid:     13908
origin:  transient — started on-demand by `claude --bg` (pid 73212) in C:\Users\kir\Documents\Claude\zwave
  bg workers:   2 running (control.sock), 2 in roster.json
```

The resume used the daemon that was already live. It did not start a new one.

Session file `%USERPROFILE%\.claude\sessions\69048.json`, selected fields:

| Field | Value |
|---|---|
| `kind` | `bg` |
| `procStart` | `134403574778031049` |
| `pidDomain` | `win32:kirstation4` |
| `bridgeSessionId` | `session_01Tgv7uxnqyiD2bixqtLD5JK` |
| `status` | `idle` |
| `jobId` | `dd5e5d91` |
| `messagingSocketPath` | `\\.\pipe\LOCAL\cc-msg-...` |

The file is in the same folder as the files of interactive sessions. The `kind` in the file is `bg`, but `claude agents` shows `background`.

The daemon log has `bg spawned dd5e5d91 (shell)`.

The claude.ai record of the session (`session_01Tgv7uxnqyiD2bixqtLD5JK`) has these values:

- `connection_status` is `connected`, and `environment_kind` is `bridge`.
- The title is `Reply with the single word SEED.`. That is the first prompt, not the job name `dd5e5d91`. So the owner did not find the session at first.

The owner sent `test` from the Claude app at 16:51:45Z. The transcript has the answer one second later:

```
16:51:45 user       test
16:51:46 assistant  Hi, I got your "test" message. ...
```

Result: pass.

Cleanup: `claude stop dd5e5d91` printed `stopped dd5e5d91`, and `claude rm dd5e5d91` printed `removed dd5e5d91`. The session pid and the pty host pid were gone after the stop. With the owner's permission, the spike also stopped the owner's old test session `76cab2dc`. The daemon 13908 then logged `idle 5s with no clients — exiting` and exited.

## W2: process tree of the session

Chain from `Get-CimInstance Win32_Process`, command lines cut to 120 characters:

```
69048 claude.exe  --resume dd5e5d91-2a71-4ec3-820a-227fabe4a8d4 --remote-control
59040 claude.exe  --bg-pty-host \\.\pipe\cc-daemon-a9d9ac3ef8604dcf-pty-dd5e5d91 200 50 -- C:\Users\kir...
13908 claude.exe  daemon run --origin transient --spawned-by "{\"label\":\"claude --bg\",\"cwd\":\"C:\\...
66904 (no longer exists)
```

The session has the MCP servers of the user as children, for example `serena.exe` and `node.exe`.

Result: the daemon is not a child of the shell of the spike, and not a child of the agent. The owner started it from a terminal for an earlier test. Its parent is gone, so the chain ends at the daemon.

### Job objects

`IsProcessInJob` gives these results:

| Process | In a job |
|---|---|
| Spike tool shell (`pwsh.exe`) | no |
| Spike session `claude.exe` 68800 | yes |
| Agent `claude remote-control` 57804 | yes |
| Agent `claude-rc-launcher.exe` 32872 | yes |
| `powershell.exe` 63224 (run script) | no |
| WinSW 62224 | no |
| Daemon 13908 | no |
| pty host 59040 | yes |
| Session 69048 | yes |

The daemon is not in a job, but its pty hosts and sessions are. This suggests two things. These are not proven yet.

- The daemon breaks away from the job of the process that starts it.
- The daemon puts its sessions in a job of its own. If that job kills on close, the sessions die with the daemon. That is different from Linux. W4 step 7 tests it.

### A new daemon from a shell inside the agent

When no daemon was live, the spike started a new test session `6758f215` from its clean child shell. That shell is in the tree of the agent. The resume printed one new line first:

```
Starting background service…
backgrounded · 6758f215 (idle — send a prompt to start)
```

`claude daemon status`:

```
pid:     69584
origin:  transient — started on-demand by `claude --bg` (pid 67328) in C:\Users\kir\git\rc-bg-spike
```

Chain of the new session, with `IsProcessInJob`:

```
64436 claude.exe    job=yes  --resume 6758f215-63a9-4541-b10f-7bfa89b75a1f --remote-control
25508 claude.exe    job=yes  --bg-pty-host \\.\pipe\cc-daemon-a9d9ac3ef8604dcf-pty-6758f215 200 50 -- C:...
69584 claude.exe    job=no   daemon run --origin transient --spawned-by "{\"label\":\"claude --bg\",...,\"pid\":67328}"
72832 WmiPrvSE.exe
2096  svchost.exe
1964  services.exe
```

Result: the parent of the daemon is `WmiPrvSE.exe`, the WMI provider host. Claude Code starts the on-demand daemon through WMI (`Win32_Process.Create`). This is the same method that W6 proposes.

- The daemon is not in the tree of the agent, even when a process of the agent starts it.
- The daemon is not in a job.
- The caller `claude --bg` (pid 67328) and the clean shell (pid 65000) exited at once. The daemon stayed.
- A tree kill by WinSW follows `ParentProcessId` from the service. It cannot reach this daemon.

## W3: survival of an agent restart

The state before the restart:

| Process | Pid | Start time |
|---|---|---|
| Daemon | 69584 | 2026-11-28T11:52:16.19-05:00 |
| pty host of `6758f215` | 25508 | 2026-11-28T11:52:16.42-05:00 |
| Session `6758f215` | 64436 | 2026-11-28T11:52:16.49-05:00 |
| WMI host, parent of the daemon | 72832 | 2026-11-28T11:35:37-05:00 |
| Agent `claude-rc-launcher.exe` | 32872 | 2026-11-27T16:28:27-05:00 |
| WinSW | 62224 | 2026-11-27T16:28:26-05:00 |

The owner restarted the service with `Restart-Service claude-rc-launcher` at about 16:57:05Z. The restart ended the spike session, and the owner opened it again.

The state after the restart:

| Process | Pid | State |
|---|---|---|
| Daemon | 69584 | alive, same start time, uptime 608 s |
| pty host | 25508 | alive, same start time |
| Session `6758f215` | 64436 | alive, same start time |
| Old agent | 32872 | gone |
| Old WinSW | 62224 | gone |
| New WinSW | 17944 | started 11:57:05 |
| New agent | 71700 | started 11:57:05 |

The claude.ai record of the session (`session_01Tgv7v2YBnQnfv3m5v9nJBq`) shows `connection_status: connected`. The owner sent `test` from the Claude app at 16:57:42Z, after the restart. The transcript has the answer at 16:57:46Z.

Result: pass. The on-demand daemon survives a restart of the agent service. Its sessions keep Remote Control. The reason is the WMI start of the daemon (see W2).

Other notes:

- Claude Code renamed the job after the first turn. `claude agents` now shows the name `single word seed reply`, and claude.ai shows the same title.
- The daemon log has no line for the restart. The daemon did not notice it.

## W6: a process start outside the agent

Not run. W3 shows that an on-demand daemon survives the agent. Claude Code already starts the daemon through WMI, so its parent is `WmiPrvSE.exe` (see W2).

## W7: process start time and boot time

Commands and results, for the live session pid 69048:

```
(Get-CimInstance Win32_OperatingSystem).LastBootUpTime   2026-11-27T11:54:53.8009840-05:00
(Get-Process -Id 69048).StartTime                        2026-11-28T11:37:57.8031049-05:00
(Get-Process -Id 69048).StartTime.ToFileTimeUtc()        134403574778031049
procStart in 69048.json                                  134403574778031049
Win32_Process CreationDate                               2026-11-28T11:37:57.8031040-05:00
startedAt in 69048.json (Unix ms)                        2026-11-28T16:37:58.144Z
```

Result: pass. The two values are equal.

- `procStart` is the Windows FILETIME of the process creation. That is UTC, in 100 ns units since 1601.
- `StartTime.ToFileTimeUtc()` gives the same number exactly. The difference is 0.
- `Win32_Process.CreationDate` has microseconds only. Do not compare it with `procStart` for equality.
- `startedAt` is the time when Claude Code wrote the file. It is about 340 ms later than the process start.
- A `procStart` older than `LastBootUpTime` shows a pid from before a reboot.
