# Start a session in the background with Remote Control

Date: 2026-11-28. Claude Code version of all checks: 2.1.332. Linux checks ran on aihub. Windows checks ran on KIRSTATION4 (see `docs/superpowers/handover/2026-11-28-windows-background-sessions-findings.md` on the branch `spike/windows-background-sessions`).

## Goal

A session that is not remote controlled gets an action in the web UI: "Start in background with Remote Control". The node then runs the session as a Claude Code background session with Remote Control on. After that, the owner can reach the session from claude.ai or the Claude app.

## The two cases

1. The session is inactive. No process holds it. The node starts it at once. The UI asks nothing.
2. The session is active. A process holds it, and that process is not remote controlled. The UI shows a warning first. The node must stop that process and start the session again. Work in progress in that process can be lost. The UI says this. If the session is busy, the UI also says that.

## Which sessions get the action

- A session that a `claude remote-control` server created does not get it. If someone opens such a session on claude.ai, its server brings it back. A second process for the same transcript then competes with the server's process. A server session has a uuid version 5 id: the third group of the id starts with `5`, for example `2c82c1e2-c87f-5ad0-8721-058760173de5`. Terminal sessions, `claude -p` sessions and background sessions have random version 4 ids.
- A live session that is already remote controlled (`live.remoteControl` is true) does not get it.
- Every other session gets it. This includes an inactive session that had Remote Control before.

## The two platforms

Linux and Windows differ in one step only: where the Claude Code daemon runs.

- On Windows, Claude Code starts its on-demand daemon through WMI. The daemon's parent is `WmiPrvSE.exe`, so it is outside the agent's process tree and outside any job. It survives a restart of the agent service. The node needs no step for the daemon.
- On Linux, an on-demand daemon joins the cgroup of the process that starts it. The node service has `KillMode=control-group`, so a node restart kills such a daemon and all its sessions. A double fork or `setsid` does not help, because systemd kills by cgroup. So the node runs the daemon in its own persistent unit, and that unit must run before any resume.

Everything else is shared: the start command, the trust step and the stop of a live process. On Windows, every Claude Code command of the node runs with the restricted token that the instances get (`restrictedSpawn` in `server/src/win/token.ts`).

## How the node starts a session

The node does each step as the instance user. On Linux, the environment comes from `asUser`. That function replaces the whole environment, so no `CLAUDE_CODE_*` variable from the node reaches Claude Code. The working directory is the real root of the session (the pinned root), because `claude --resume` finds the transcript from the working directory. The program is the instance user's `claude`.

1. Trust. A background resume in an untrusted folder exits with code 1 and never asks. So the node checks the session's real root with `TrustStore.checker`. If the root is not trusted, the node adds it with the same `TrustStore.add` as instance creation. Claude Code rewrites `.claude.json` often. A second writer can lose a change, so the node writes the file as rarely as possible.
2. Stop a live process. For a live session of kind `bg`, the node runs `claude stop <short id>`. For any other kind, the node first checks that the process start time still equals `procStart`. Then it stops the process. On Linux it sends SIGTERM and waits up to 10 seconds. Then it sends SIGKILL and waits up to 5 seconds more. On Windows it ends the process at once. If a live file still names the session after that, the node stops with an error.
3. Old job. If `claude agents --json --all` lists a job for the session, the node runs `claude rm <short id>`. A flag on a session with a job starts a copy with a new id.
4. Daemon. This is the only platform step. On Linux, the node makes sure that the daemon unit runs (see "The Linux daemon unit"). On Windows, nothing happens.
5. Resume. The node runs `claude --bg --remote-control --resume <session id>` with no prompt. The output must contain `backgrounded · <short id>`. Output with `started a copy as` is a failure. On Linux, output with `Starting background service` is a failure too. Claude Code then started its own daemon in the node's cgroup. On Windows, that line is normal.

The short id is the first 8 characters of the session id. Only one start can run for a session at a time. A second request for the same session gets 409.

## The Linux daemon unit

The node writes one persistent unit per instance user. It uses the same unit folder and the same method as for the instance units:

- Name: `claude-rc-daemon-<user>.service`.
- `User=<user>` on a system-scope node. A user-scope node writes a user unit without `User=`.
- `Environment=` lines for `HOME` and `PATH`, from the instance user's `RunAs`. Background sessions take their environment from the daemon, not from the caller.
- `ExecStartPre=-<claudeBin> daemon stop --any --keep-workers`. When Claude Code updates itself, the daemon starts a new daemon and exits. With `KillMode=process`, the new daemon stays in the unit, and each later `daemon run` fails with "another daemon is already running". This line stops that daemon before each start and leaves the sessions running. If no daemon runs, the `-` lets the start go on. Added on 2026-12-01 after a restart loop on a node.
- `ExecStart=<claudeBin> daemon run`. This is the foreground mode. It did not exit in 15 minutes with no session.
- `KillMode=process`. With it, a crash or restart of the daemon leaves its sessions alive, and the new daemon adopts them. With the default, systemd kills every session.
- `Restart=always`, `RestartSec=5`, and `WantedBy=multi-user.target` (or `default.target` for a user unit).

The node writes and enables the unit the first time that it starts a background session for that user. Before each resume, the node runs `systemctl start` on the unit. Then it waits up to 10 seconds until `claude daemon status` prints `origin:  foreground`. A running on-demand daemon yields to it.

A user unit on a user-scope node runs without a login only with lingering on. If `loginctl show-user <user> -p Linger` does not print `Linger=yes`, the node answers 501.

## Verified facts

On both platforms:

- `claude --bg --remote-control --resume <id>` with no prompt starts the session idle, with Remote Control on. It adds no message to the conversation, and the session keeps its id.
- Any flag on a session that already has a background job starts a copy. After `claude rm <short id>`, the flags apply in place. `claude rm` keeps the transcript.
- A foreground daemon makes an on-demand daemon yield (`asking it to yield to origin=foreground`). It adopts the sessions. Adoption does not move a process.
- If the daemon dies and its sessions stay alive, the sessions keep Remote Control. A new daemon adopts them (`bg adopt: adopted=1`).
- If the sessions die too, a new daemon does not restart them (`dead=1`). `claude respawn <short id>` restarts one with the same claude.ai record and its history.
- `claude stop` archives the claude.ai session record. A later resume or respawn brings it back. claude.ai cannot wake a stopped session.
- `claude remote-control --session-id` refuses every session that a server did not create ("has no environment").
- A new session's claude.ai title is its first prompt. Claude Code renames it after the first turn. Find sessions by `bridgeSessionId`, never by title.

On Linux:

- A background session with Remote Control on runs beside a `claude remote-control` server in the same folder. It does not change `bridge-pointer.json`.
- A background session stayed alive and reachable for 2 hours with no input.

On Windows:

- `procStart` in the session file is the FILETIME of the process start. It equals `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()`. `pidDomain` is `win32:<machine name>`.
- `claude agents --json` reports the kind `background`, and the session file says `bg`.
- A daemon in a WinSW service with the admin token makes pipes that the restricted instances cannot open. `claude daemon status` then says `not running`. So Windows must not use a daemon service.

## Limits

- The daemon is shared by all instances of one user. So a background session does not get the environment lines of an instance unit (`SSH_AUTH_SOCK`, the SSH control socket). SSH delegation does not work in these sessions.
- When a person stops the background session, claude.ai cannot reach it until something on the node resumes it again.
- `claude daemon stop` ends all background sessions of the user, unless `--keep-workers` is given. This is from the help text and not tested with sessions running.
- The node keeps a daemon unit after the last instance of its user goes away.
- The daemon unit becomes the daemon for all `claude --bg` work of that user on the host, not only for the node's sessions. On aihub that user is root, so it also serves the owner's own background agents.
- One daemon serves the whole Windows account. So on a node whose service account is an administrator, background sessions always run with the restricted token. This holds for `(admin)` instances too.
- On Linux, the restart of a live session needs the native install of Claude Code. Before the node stops a process, it checks that the program of the process is in the folder of the instance user's `claude` program. The node refuses a process of another install with 409.

## Not proven yet

- A real reboot, on both platforms. After it, the sessions are expected to show as inactive, with the action offered again.
- The one-hour idle stop on Windows. On Linux, it did not happen within 2 hours.
- `systemd-run --scope` as another way to get a separate cgroup on Linux.

## Out of scope

- A restart after a reboot. A reboot ends the background sessions. After the boot, each one shows as an inactive session without Remote Control, so the web offers the action again. One click brings it back with the same claude.ai URL and its history. This was descoped on 2026-11-28, because an automatic restart needs a record of the sessions, a periodic check and a guard against a shutdown race. A button that starts all of them again is a possible follow-up.
- Turning on Remote Control inside a running process. No supported way exists.
- The `remoteControlAtStartup` setting and any settings file.
- The daemon's own Remote Control servers (`claude daemon remote-control add`). They are behind a feature flag that is off. Check again with new versions.
- Showing or managing background agents in general.

## Task 1 results

Date: 2026-11-28, on aihub, with Claude Code 2.1.332. No non-root user on aihub has Claude Code signed in, so the unit ran with `User=root`.

- Step 1 passed. With `claude-rc-daemon-root.service` enabled, `claude daemon status` printed `origin:  foreground`. The resume printed `backgrounded · b4a7d587` and no `Starting background service`. The session ran in `0::/system.slice/claude-rc-daemon-root.service`.
- Step 2 was skipped. The session was outside the node's cgroup, and Task 10 restarts the node.
- Step 3 passed. After `systemctl restart claude-rc-daemon-root`, the session was still alive, and the log had `bg adopt: adopted=1 respawned=0 dead=0`.
- Step 4 passed. A child folder of the trusted `/opt/rctest-tmp`, with no trust entry of its own, took a background resume. Claude Code added no entry for it. So a trusted instance folder covers its session folders.
- Step 5 passed. The sessions, the unit file and the unit are removed.
