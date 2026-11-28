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
| W4 | pass, elevated | Sessions survive a service restart and a daemon kill. Restricted clients cannot reach a service daemon with an admin token. |
| W5 | pass, elevated | After a kill of all processes, the new daemon logs `dead=1`. `claude respawn` restores the session with the same URL and history. |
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

## W4: the daemon in its own WinSW service

### Setup

The files are in `C:\Users\kir\rc-bg-spike\daemon-svc`:

- `claude-daemon-test.exe` is a copy of the WinSW 2.12 program of the agent.
- `claude-daemon-test.xml` has the id `claude-daemon-test`, the program `C:\Users\kir\.local\bin\claude.exe` and the arguments `daemon run`.
- The XML has `<onfailure action="restart" delay="5 sec"/>`, `<stoptimeout>15 sec</stoptimeout>` and `<startmode>Manual</startmode>`.

The owner installed it with `claude-daemon-test.exe install /p` and started it. The service runs as `.\kir`. The WinSW log shows two failed tries before the install worked:

```
FATAL - Failed to create service. The account name is invalid or does not exist, or the password is invalid ...
FATAL - Failed to create service. The specified domain either does not exist or could not be contacted.
INFO  - Service 'Claude daemon test (spike) (claude-daemon-test)' was installed successfully.
```

The account must have the form `.\kir`.

### Handover from the on-demand daemon

The on-demand daemon 69584 and the session `6758f215` of W3 were live at the start. The daemon log:

```
17:17:23.024Z ─── daemon start ─── version=2.1.332 pid=84196 origin=foreground
17:17:23.053Z transient daemon running (pid=69584, origin=transient) — asking it to yield to origin=foreground
17:17:23.061Z yielding to a foreground/service daemon — bg workers will be re-adopted
17:17:23.069Z shutting down (cause=yield, uptime=1507s, leases=0, live_workers=1)
17:17:23.197Z bg adopt: adopted=1 respawned=0 dead=0
```

- The new daemon 84196 is a child of WinSW 83572.
- The old daemon 69584 exited. Its pty host 25508 and session 64436 stayed alive.
- The claude.ai record of the session still shows `connection_status: connected`.
- The pty host 25508 still has the dead pid 69584 as its parent. A tree kill from WinSW cannot reach it. So this session cannot test step 6.

Result: the handover works as on Linux.

### The service daemon cannot be reached from a restricted token

`claude daemon status` from the shell of the spike:

```
not running
  control.sock: unreachable (connect ECONNREFUSED \\.\pipe\cc-daemon-*-control)
  bg workers:   1 in roster.json (control unreachable)
  warning:      supervisor not running but 1 worker in roster — running `claude agents` restarts the daemon ...
```

The pipe `\\.\pipe\cc-daemon-a9d9ac3ef8604dcf-control` exists. A direct connect from .NET gives `Access to the path is denied.` The CLI reports this as `ECONNREFUSED` and `not running`.

The security descriptors of the pipes:

```
control (made by the service daemon):
  O:BA D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;BA)(A;;FR;;;WD)(A;;FR;;;AN)
rv-6758f215 (made by the on-demand daemon):
  O:<user SID> D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;<user SID>)(A;;FR;;;WD)(A;;FR;;;AN)
```

The token of the shell of the spike:

```
Mandatory Label\Medium Mandatory Level
BUILTIN\Administrators                                         Group used for deny only
NT AUTHORITY\Local account and member of Administrators group  Group used for deny only
NT AUTHORITY\SERVICE                                           Enabled group
```

The account `kir` is an administrator. The agent starts each instance with a restricted token (see `server/src/win/token.ts` and `docs/install.md`). The shell of the spike has that restricted token.

The daemon in the WinSW service has the full admin token of the account. So it makes its pipes with the owner `BUILTIN\Administrators`. The user SID gets no full access. A restricted client gets read access only and cannot connect.

The on-demand daemon of W2 and W3 had the restricted token of its caller. Its pipes give full access to the user SID, so it worked.

Consequences:

- A daemon in a service of an admin account cannot serve the restricted instances of the node.
- The CLI then says `not running`. A node that reads this would think that no daemon exists.
- The warning says that `claude agents` would start a daemon again. That can make a second daemon next to the service daemon. The spike did not test this.
- A normal non-elevated desktop shell probably fails in the same way. This is inferred and not tested.

The spike shell also cannot stop the service daemon. It runs at High integrity.

Steps 4 to 7 then go through an elevated peer session.

The same problem blocks messages between sessions. The spike session sent a message to the elevated peer `elevated-spike` at `\\.\pipe\LOCAL\cc-msg-...`. The send failed with `connect ECONNREFUSED`. `ListAgents` also does not show the elevated peer. A restricted session and an elevated session of the same user cannot reach each other in this direction.

### Steps 4 to 7 from an elevated session (all results elevated)

The rest of W4 runs from the elevated peer session. Every result in this part comes from an elevated client. The sessions of the node run restricted.

The token of the elevated session, from `whoami /groups`:

```
Mandatory Label\High Mandatory Level
BUILTIN\Administrators                                         Enabled group, Group owner
NT AUTHORITY\Local account and member of Administrators group  Enabled group
```

### Step 4: origin of the service daemon (elevated)

`claude daemon status` in a clean child shell:

```
pid:     84196
version: 2.1.332
uptime:  1017s
origin:  foreground
  control.sock: reachable
  bg workers:   1 running (control.sock), 1 in roster.json
```

Result: pass (elevated). The origin is `foreground`, as expected. The elevated client reaches the control pipe.

### Step 5: a new session under the service daemon (elevated)

Commands, in a clean `pwsh -NoProfile` child shell, in `C:\Users\kir\git\rc-bg-spike`:

```
claude -p --session-id 693b477f-6144-46f4-9e5c-e7244169f978 "Reply with the single word SEED. Do not call any tools."
claude --bg --remote-control --resume 693b477f-6144-46f4-9e5c-e7244169f978
```

The resume printed `backgrounded · 693b477f (idle — send a prompt to start)` with exit code 0. It did not print `Starting background service…`, because the service daemon was live.

The daemon log has `bg spawned 693b477f (shell)`. The session file `83444.json` has `kind` `bg`, `status` `idle` and a `bridgeSessionId` (`session_01Tgv7uxVCLNdNmqXwgicwug`).

Chain of the new session, with `IsProcessInJob`:

```
83444  claude.exe              job=yes  --resume 693b477f-6144-46f4-9e5c-e7244169f978 --remote-control
57604  claude.exe              job=yes  --bg-pty-host \\.\pipe\cc-daemon-a9d9ac3ef8604dcf-pty-693b477f 200 50 -- C:...
84196  claude.exe              job=no   daemon run
83572  claude-daemon-test.exe  job=no   (WinSW)
1964   services.exe            job=no
1880   wininit.exe             job=no
```

Result: pass (elevated). The parent of the pty host is the service daemon. So a tree kill by WinSW can reach this session. The daemon is not in a job, but the pty host and the session are.

### Step 6: restart of the test service (elevated)

With the owner's yes, the spike ran `Restart-Service claude-daemon-test` once at 17:36:35Z. The XML was not changed. It has no stop setting.

The state after the restart:

| Process | Pid | State |
|---|---|---|
| Old daemon | 84196 | gone |
| Old WinSW | 83572 | gone |
| New WinSW | 85560 | started 12:36:35 |
| New daemon | 66352 | started, `origin: foreground` |
| pty host of `693b477f` (child of the daemon) | 57604 | alive, same start time |
| Session `693b477f` | 83444 | alive, same start time, `status` `idle` |
| pty host of `6758f215` (orphan) | 25508 | alive |
| Session `6758f215` | 64436 | alive |

The daemon log:

```
17:36:35.131Z shutting down (cause=signal, uptime=1152s, leases=0, live_workers=2)
17:36:36.171Z ─── daemon start ─── version=2.1.332 pid=66352 origin=foreground
17:36:36.209Z bg adopt: adopted=2 respawned=0 dead=0
```

The WinSW log:

```
12:36:35,123 DEBUG - ProcessKill 84196
12:36:35,128 DEBUG - Stopping process 84196...
12:36:35,473 DEBUG - Process 84196 canceled with code 0.
12:36:35,475 INFO  - Finished claude-daemon-test
```

Result: pass (elevated). The session that was a child of the daemon survived. The restart took about 1 second.

- The daemon got the stop signal and shut down cleanly in 350 ms. It left its workers alive, as in the yield case.
- The WinSW log has no line for a child process. WinSW stopped only the daemon.
- The pty host now has the dead pid 84196 as its parent, as the orphan of the handover had.

What the spike found about a setting like `KillMode=process`:

- A string search of the WinSW 2.12 program found `stopParentProcessFirst`, `stoparguments`, `stopTimeout` and `StopProcessTree`.
- The search did not find `stopexecutable`, which WinSW 2.12 knows. So the search is incomplete. It does not prove that no setting exists.
- No setting was necessary in this test. The default stop did not kill the children.
- The WinSW log has no stop line for a child pid. Why WinSW did not stop the children is not proven.
- The orphan pty hosts keep the dead daemon pid as their parent. So a search by parent pid can still find them.
- A daemon that does not exit in the `stoptimeout` is not tested. WinSW then may kill the whole tree.

A candidate setting, not tested: `<stopexecutable>` with `<stoparguments>daemon stop --keep-workers</stoparguments>`. The flag `--keep-workers` is in `claude daemon --help`. WinSW 2.x probably skips its tree kill when `stoparguments` is set. The spike did not test `stopparentprocessfirst` or `stopexecutable`. The owner allowed one restart.

### Step 7: hard kill of the daemon (elevated)

After step 6, no session was a child of the live daemon 66352. So the spike started a third test session `0ada570a` first:

```
83068  claude.exe              job=yes  --resume 0ada570a-842a-4167-aa76-ef38bf164033 --remote-control
83380  claude.exe              job=yes  --bg-pty-host \\.\pipe\cc-daemon-a9d9ac3ef8604dcf-pty-0ada570a 200 50 -- C:...
66352  claude.exe              job=no   daemon run
85560  claude-daemon-test.exe  job=no   (WinSW)
1964   services.exe
```

Then the spike ran `Stop-Process -Id 66352 -Force` at 17:37:43.670Z.

What happened next:

1. WinSW 85560 exited with the daemon.
2. Windows logged event 7031: `The Claude daemon test (spike) service terminated unexpectedly. ... Restart the service.`
3. After 5 seconds, a new WinSW 43552 started a new daemon 27936.

The daemon log:

```
17:37:30.929Z bg spawned 0ada570a (shell)
17:37:49.216Z ─── daemon start ─── version=2.1.332 pid=27936 origin=foreground
17:37:49.360Z bg adopt: adopted=3 respawned=0 dead=0
```

The old daemon wrote no `shutting down` line, because the kill gave it no chance.

The state after the kill:

| Process | Pid | State |
|---|---|---|
| Killed daemon | 66352 | gone |
| pty host of `0ada570a` | 83380 | alive, same start time |
| Session `0ada570a` | 83068 | alive, `status` `idle` |
| pty host and session of `693b477f` | 57604, 83444 | alive |
| pty host and session of `6758f215` | 25508, 64436 | alive |

Result: pass (elevated). All three sessions survived, and the new daemon adopted them.

- This disproves the guess of W2. The job of the pty host does not kill the session when the daemon dies.
- The restart of the daemon takes about 5 seconds, from the `onfailure` delay.

Remote Control after the kill: at the owner's request, the spike sent `test` itself. It used Claude in Chrome on the claude.ai page of `session_01Tgv7v2XsvPYWhhB2Z1CEuU`. The page showed the environment `Remote Control`. The transcript of `0ada570a`:

```
17:41:00 user       test
17:41:04 assistant  I'm here and working. What should I work on?
```

The session kept Remote Control through the hard kill of its daemon and the adoption by the new daemon.

### Cleanup of W4

1. The spike ran `claude stop` and `claude rm` for `6758f215`, `693b477f` and `0ada570a`. All six pids were gone after that.
2. With the owner's yes, the spike ran `claude-daemon-test.exe stop` and `claude-daemon-test.exe uninstall` at 17:45Z.
3. WinSW logged `Service ... was uninstalled successfully`. The daemon 27936 exited with code 0.
4. `claude daemon status` then printed `not running`.

The files in `C:\Users\kir\rc-bg-spike\daemon-svc` stay. The owner can delete the folder.

### Result of W4

Pass, with one blocker. Every result of steps 4 to 7 is elevated.

- The service daemon has `origin: foreground`, and an on-demand daemon yields to it.
- Its sessions survive a service restart and a hard kill of the daemon. They keep Remote Control.
- WinSW 2.12 needs no extra setting for this.
- The blocker: a service that runs with the full admin token makes pipes that the restricted instances of the node cannot open.

## W5: respawn after a simulated reboot (all results elevated)

W5 uses the on-demand path, because W3 shows that the node uses it. The owner allowed an elevated run. So the daemon of this check has the full admin token. The node starts it with a restricted token.

### Steps

1. In a clean child shell, the spike made the test session `575e636d-e0f4-4e34-b007-8317eeaad481` and ran `claude --bg --remote-control --resume` on it.
2. The output had `Starting background service…` and `backgrounded · 575e636d`. The new daemon 43676 had `origin: transient`.
3. The spike killed the daemon 43676, the pty host 63416 and the session 18376 in one `Stop-Process` call at 17:45:49Z.
4. The spike ran `claude respawn 575e636d`. This started a new on-demand daemon and the session.

The chain before the kill:

```
18376  claude.exe    job=yes  --resume 575e636d-e0f4-4e34-b007-8317eeaad481 --remote-control
63416  claude.exe    job=yes  --bg-pty-host \\.\pipe\cc-daemon-a9d9ac3ef8604dcf-pty-575e636d 200 50 -- C:...
43676  claude.exe    job=no   daemon run --origin transient --spawned-by "{\"label\":\"claude --bg\",...}"
80964  WmiPrvSE.exe  job=yes
```

### Restart of the daemon

The handover says to let a new on-demand daemon start. The spike found no command that only starts it:

- `claude daemon --help` has no start command.
- `claude agents --json --all` did not start the daemon. It showed the session with `state` `failed`.
- `claude daemon status` says that `claude agents` restarts the daemon. But the plain `claude agents` needs a terminal. It exits with code 1 when its output goes to a pipe.

So `claude respawn` started the new daemon. Its output:

```
Starting background service…
restarted 575e636d
exit=0
```

The daemon log:

```
17:46:13.805Z ─── daemon start ─── version=2.1.332 pid=85644 origin=transient
17:46:13.961Z bg adopt: adopted=0 respawned=0 dead=1
17:46:14.056Z bg spawned 575e636d (fleet)
```

The `bg adopt` line has `dead=1`, as on Linux. The new daemon did not restart the session by itself. The `respawn` did.

### The respawned session

| Item | Before the kill | After the respawn |
|---|---|---|
| Session pid | 18376 | 82788 |
| pty host pid | 63416 | 14720 |
| Daemon pid | 43676 | 85644 |
| `bridgeSessionId` | `session_01Tgv7v2MSNmbiXBY1ZC8k9v` | `session_01Tgv7v2MSNmbiXBY1ZC8k9v` |

The respawned session resumes from the path of the transcript file, not from the session id:

```
82788  claude.exe  --resume C:\Users\kir\.claude\projects\C--Users-kir-git-rc-bg-spike\575e636d-....jsonl --remote-...
```

The owner asked the spike to send the message of W4 step 7 itself. The spike used the same method here without a new request. It sent a message through Claude in Chrome, on the claude.ai page of the same `bridgeSessionId`. The page showed the old history and the environment `Remote Control`. The transcript:

```
17:46:44 user       test: what single word did you reply with before? Do not call any tools.
17:46:47 assistant  SEED
```

Result: pass (elevated). The session came back with the same URL and its history. It answered from the Claude app page.

### Cleanup of W5

`claude stop 575e636d` and `claude rm 575e636d` worked. The daemon then logged `idle 5s with no clients — exiting`. The pids 82788, 14720 and 85644 were gone after that.

### A note from the help text

`claude daemon --help` says this:

```
Idle background sessions usually stop after about an hour.
```

The spike did not test it. The node must expect that an idle session stops by itself.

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

## What is left

### Failed checks

No check failed. W6 was not run, because W3 passed.

The results of W4 steps 4 to 7 and of W5 come from an elevated client. The node runs its sessions with a restricted token.

### Open questions

1. A daemon in a WinSW service of an admin account makes pipes that restricted clients cannot open. Can the service daemon run with a restricted token? Options are the token code of the agent, or a non-admin account.
2. W3 shows that the on-demand daemon survives an agent restart. Is the on-demand path enough for the node, with no daemon service?
3. After a reboot, probably nothing starts the on-demand daemon. No real reboot was tested. The node must then run `claude respawn <short id>` for each session that it owns. W5 shows that this works.
4. `claude agents --json --all` does not start a daemon. The plain `claude agents` needs a terminal. Is there a command for scripts that starts the daemon and adopts live sessions?
5. When the service daemon is unreachable, the CLI says `not running`. Can a client then start a second daemon next to the service daemon? This is not tested.
6. WinSW 2.12 did not kill the children at a stop. The cause is not proven. What happens when the daemon does not exit in the `stoptimeout`?
7. `stopparentprocessfirst` and `stopexecutable` are not tested. Does `stopexecutable` with `daemon stop --keep-workers` keep the sessions alive at a stop?
8. Do W4 and W5 give the same results from a restricted shell? An on-demand daemon from a restricted caller had pipes for the user SID in W2 and W3.
9. The help text says that idle background sessions stop after about an hour. How does the node show such a session? Does `claude respawn` bring it back?
10. The claude.ai title of a new session is its first prompt, not its job name. Claude Code renames it after the first turn. The node must find sessions by `bridgeSessionId`, not by title.
11. The idle text of the resume output has an em-dash character. A parser must accept it.
12. A restricted session cannot send a message to an elevated session of the same user. This can matter for agents that talk to each other.

### Cleanup steps for the owner

1. The test service `claude-daemon-test` is already removed. The spike ran `claude-daemon-test.exe uninstall` with the owner's yes.
2. Delete the folder `C:\Users\kir\rc-bg-spike`. It has the WinSW copy, its XML and its logs.
3. Delete the scratch folder `C:\Users\kir\git\rc-bg-spike`.
4. Delete the transcripts in `%USERPROFILE%\.claude\projects\C--Users-kir-git-rc-bg-spike`, if you do not need them.
5. Archive or delete the test sessions on claude.ai. Their titles start with `Reply with the single word SEED` or `single word seed reply`.
6. The roster still lists the old session `76cab2dc` of the owner as `stopped`. Run `claude rm 76cab2dc` if you do not need it.
7. No daemon is live now. `claude daemon status` prints `not running`, with 0 workers in `roster.json`.
