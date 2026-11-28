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
| W1 | not run | In progress. |
| W2 | not run | In progress. |
| W3 | not run | In progress. |
| W4 | not run | In progress. |
| W5 | not run | In progress. |
| W6 | not run | In progress. |
| W7 | not run | In progress. |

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

The idle text uses an em-dash character on Windows. The handover says that Linux uses a dash. A parser must accept both.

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

Message from the Claude app: pending.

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

Result: pass.

- `procStart` is the Windows FILETIME of the process creation. That is UTC, in 100 ns units since 1601.
- `StartTime.ToFileTimeUtc()` gives the same number exactly. The difference is 0.
- `Win32_Process.CreationDate` has microseconds only. Do not compare it with `procStart` for equality.
- `startedAt` is the time when Claude Code wrote the file. It is about 340 ms later than the process start.
- A `procStart` older than `LastBootUpTime` shows a pid from before a reboot.
