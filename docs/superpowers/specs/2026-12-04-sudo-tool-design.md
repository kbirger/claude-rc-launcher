# Sudo as a tool call: design

Status: draft for the owner's review, 2026-12-04. It is the second of two candidate designs for sudo on Windows nodes. The first is the CLI model in `2026-12-04-windows-sudo-design.md`. The owner asked for a plan for each design, to compare them. Neither design is approved. Some parts wait for a spike. They are marked "Waits for the spike".

## Intent

A session on a Windows node must be able to run commands with administrator rights after the owner approves the exact text on the phone. The owner asked whether `claude-rc sudo`, a command that the agent chains in its shell, is the wrong shape. This design gives the agent a tool of its own instead: an MCP tool `sudo` that takes a script and a reason and returns the exit code and the output.

The core does not change. The node builds a request, the hub carries it to authentik, the owner approves it with a passkey, and a component with root or SYSTEM rights checks the ticket and runs exactly what the ticket holds. The guarantees of the Linux design (`2026-12-02-sudo-approval-design.md`) hold: the hub cannot forge, widen or reuse an approval.

## Words used here

The words of the Linux design and of the CLI draft apply: request, ticket, helper, elevate service, restricted session. New words:

- Tool server: `claude-rc mcp`, a stdio MCP server. Claude Code starts one for each session. It runs as the session's account, with the same trust as `claude-rc sudo` today.
- The tool: the MCP tool `sudo` of the tool server. Its full name in Claude Code is `mcp__claude-rc__sudo`.
- Work folder: the fixed, empty folder in which every approved script runs. Only root or SYSTEM can write it.

## Goals

- The goals of the CLI draft hold: the script runs as SYSTEM, the page shows exactly what runs, the same Go code checks tickets on both systems, and sudo works whatever the rights of the node service account.
- One tool for the agent on both systems. The agent passes a script as data, so it never has to quote a command line.
- Stdin is closed by construction. The tool has no stdin to pass.
- On Windows, nothing with SYSTEM rights takes a handle, a process id or a path from the session. The elevate service makes its own output pipes.

## Non-goals

- Streaming. The owner decided on 2026-12-04 that the tool returns the output when the script ends. Most sudo commands are short, and the agent cannot act on partial output: stdin is closed and it cannot stop the script. An optional output file can come later.
- Running in the session's folder. The owner chose the fixed, empty work folder on 2026-12-04 (see "The work folder").
- A run-as account other than SYSTEM on Windows.
- Windows sudo (`sudo.exe`) and gsudo, for the reasons in the CLI draft.
- Hardening of claude-rc and authentik, as on Linux.

## Anti-goals

The anti-goals of the Linux design and of the CLI draft apply. One more:

- A tool call whose approval page does not show everything that the script itself says. The page shows the whole script, line by line, as `--script` does today.

## Approaches considered

1. The CLI model (the CLI draft). The agent runs `claude-rc sudo -- <argv>` through its shell tool, in the background. The elevate service copies the client's stdout and stderr handles. The request carries the exact program and command line.
2. The tool model (this design). The agent calls an MCP tool with a script. The tool server waits for the approval and collects the output.
3. A tool that takes a program and an argument list. Rejected. It brings back the command-line problem of Windows (`cmd /c echo a&calc`) and gains nothing over a script.

The owner chose the tool model to replace the CLI front end on Windows, and asked for plans of both models to compare (2026-12-04).

### What the tool model changes, compared with the CLI draft

- The request on Windows holds a PowerShell script, not a program path and a command line. The elevate service builds the command line from a fixed template. There is no join rule and no `.bat` rule.
- The path rule checks only the fixed interpreter (`powershell.exe`), not each program that the script calls. This is the rule of `claude-rc sudo --script` on Linux today: the helper checks `/bin/bash`, and the page shows every program that the script names.
- The elevate service creates the output pipes. `DuplicateHandle`, the console case and the high-integrity spike question go away.
- The script runs in the work folder, not in `System32`.
- The node installs the tool server for each account that has sudo on (see "How a session gets the tool").

## Design

### Overview

```
session (restricted)          tool server (session account)     node service     hub     authentik
  call sudo(script, reason) ->  claude-rc-elevate request (stdin: script)
                                -> request (base64url)
                                control socket or pipe: {op: "sudo", nonce, reason}
                                                               -> SudoBroker  -> pending -> link
                                progress every 60 s                                 owner taps passkey
                                <- ticket                      <- SudoBroker  <- code exchange
                                Linux:   sudo -n claude-rc-elevate run <ticket>, output on pipes
                                Windows: \\.\pipe\claude-rc-elevate: {ticket} -> elevate service
                                         runs the script as SYSTEM, sends output and exit code
  <- result: exit code, stdout, stderr
```

### The tool

The tool server offers one tool, `sudo`, with these inputs:

- `script` (string, required): the script text. On Linux it is a bash script. On Windows it is a PowerShell script.
- `reason` (string, required): one line for the owner, as `--reason` today.

The tool's description says what the skill says today in short form: the script runs as root or SYSTEM in the work folder, stdin is closed, absolute paths only, the owner sees the whole script, and a script file must never be run by name. On Windows it also says to start the script with `$ErrorActionPreference = 'Stop'`, because a failed cmdlet does not stop a script without it, and to end with `exit $LASTEXITCODE` after a native program, because PowerShell otherwise returns only 0 or 1.

The result is text. It has the exit code, then stdout, then stderr. Each stream keeps at most 1 MiB. Above that, the tool server keeps the start and the end and says how many bytes it dropped. Claude Code saves a result over 25,000 tokens to a file and gives the agent the path, so the tool server does no more than that.

An error before the script runs (refused, expired, sudo off for this instance, helper missing) is a tool error with the same message table as `claude-rc sudo` today.

### Waiting and the time limits

The call stays open until the script ends. Claude Code moves a call in the main conversation that runs longer than two minutes to the background. The agent keeps working and gets a task notification when the call ends. This is how the agent learns that the script finished.

Claude Code ends a stdio call after 30 minutes with no response and no progress message. The wait for the approval is at most the request's expiry (300 seconds by default, 600 at most), far below that limit. A script that runs for more than 30 minutes needs progress messages. The tool server sends one every 60 seconds while it waits and while the script runs.

Limits:

- A subagent's call does not move to the background. The subagent waits until the script ends.
- Waits for the spike: the move to the background inside a Remote Control session, the Claude Code version on the nodes, and whether Claude Code sends a `progressToken`. Under the MCP specification, a server sends progress only for a request that carries one.

### How a session gets the tool

A settings file cannot define an MCP server. The places that can are the account's `~/.claude.json` (user scope), a project's `.mcp.json`, a plugin, and the machine-wide `managed-mcp.json`. A project file is writable by the session and depends on the folder. The managed file turns off every other MCP server of every user. So the node uses user scope.

The node installs the server in the same way and at the same time as the `sudo-access` skill (`server/src/platform/linux/ssh.ts`, `scheduleSkills`): for each account of an instance that has `sudoRequests` on, as that account, with `claude mcp add --scope user claude-rc -- <absolute path of claude-rc> mcp`. The entry holds the absolute path, because nothing puts `claude-rc` on the session's `PATH`. It changes nothing when the entry is already there with that path, and it replaces an entry with another path. When no instance of the account has sudo on, the node removes the entry and the allow rule. On Windows, the node deploys the `ssh-access` skill into the home of the service account today (`deployWindowsSkill` in `server/src/platform/windows/ssh.ts`). It gets the `sudo-access` skill and the MCP entry in the same place.

The entry reaches every session of the account, also sessions of instances that have sudo off. The tool server then answers each call with "sudo requests are off for this instance". It knows this from the instance's environment, which holds the control address and the allowed operations (`CONTROL_ALLOW_KEY`), as `claude-rc sudo` does today. The skill has the same reach today. Not yet tested: that Claude Code gives these variables to an MCP server process of a Remote Control session. Task S1 of the plan tests it before the tool server is built.

Permission: the tool only asks. The owner's passkey is the real check. A permission prompt in Claude Code before each call would ask the owner twice. The node adds the allow rule `mcp__claude-rc__sudo` to the account's `~/.claude/settings.json`, with the settings code of the permissions feature (`server/src/sessions/SettingsFile.ts`).

Waits for the spike: that a session that `claude remote-control` starts loads a user-scope server, that `claude mcp add` is safe while sessions of the account run, and whether an MCP tool without an allow rule prompts.

### The request

Linux keeps version 1 without change. The tool server runs `claude-rc-elevate request --script` with the script on stdin. The helper builds `argv` = `["/bin/bash", "-c", <script>]`, the form that `claude-rc sudo --script` makes today, so the page already shows it as a script with line numbers. Reading the script from stdin is new. It avoids putting the script on a command line.

Windows uses a new version 2, a script form. The keys in order are `v`, `node`, `user`, `runas`, `cwd`, `shell`, `script`, `rand`, `exp`:

- `v` is `2`.
- `runas` is `SYSTEM`.
- `cwd` is the Windows work folder.
- `shell` is `powershell`. It is the only value in the first version. It names the interpreter on the page and leaves room for `pwsh` later.
- `script` is the script text.
- The other keys and rules are those of version 1: canonical JSON, base64url without padding, at most 5632 bytes.

`claude-rc-elevate.exe request --script` builds it from stdin, as on Linux.

### What the authentik page shows

`show.py`, `check.py` and `validate.py` accept version 1 and the version 2 script form. For version 2, the page shows Run as `SYSTEM (administrator)`, Node, Asked by, Folder, Expires in, the interpreter, and the script as a block of numbered lines with its size and SHA-256. The display is the one that `--script` has on Linux. The release carries the expressions, and the node update applies the blueprint.

### The run step on Linux

The tool server runs `sudo -n /usr/local/libexec/claude-rc-elevate run <ticket>` with stdin `/dev/null` and stdout and stderr on pipes to itself. The helper is unchanged apart from the work folder. The tool server reads both pipes until the helper ends and returns the exit code.

### The run step on Windows

The tool server connects to `\\.\pipe\claude-rc-elevate` and sends one JSON line with the ticket. The elevate service:

1. gets the client's process id with `GetNamedPipeClientProcessId` and the account of its token, as in the CLI draft. The account must be a session account in `elevate.json`,
2. checks the ticket with the shared `CheckTicket` code. Version 2 checks: `node`, `user` (the account of step 1), `runas` is `SYSTEM`, `shell` is `powershell`, and `cwd` is the work folder,
3. applies the path rule of the CLI draft to `powershell.exe` and the work folder,
4. claims `rand`, writes the Event Log record, and stops if either fails,
5. creates two pipes for stdout and stderr and a job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
6. starts `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` suspended, with the command line `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64 of the script as UTF-16LE>`, the work folder, the fixed environment of the CLI draft plus `NoDefaultCurrentDirectoryInExePath=1`, stdin the NUL device, and a handle list of three. It puts the process in the job and resumes it,
7. converts each chunk of output from the OEM code page (`GetOEMCP()`) to UTF-8 and sends it to the client as a framed message, with the stream name. Windows PowerShell 5.1 writes redirected output in the OEM code page. The service converts it, because Bun (1.4.4) cannot decode those code pages,
8. sends the exit code when the script ends and closes the connection. If the client goes away first, it closes the job, and Windows ends the script and its children.

`-EncodedCommand` carries the script without any quoting. The script is at most about 5.5 KiB, so the encoded form stays far below the 32,767-character limit of a command line.

The message from the client holds only the ticket. The service takes the script, the folder and the interpreter from the ticket, and the account from Windows.

### The work folder

- Linux: `/var/lib/claude-rc-elevate-work`, owned by root, mode `0755`.
- Windows: `C:\ProgramData\claude-rc-elevate\work`, under the protected folder of the CLI draft.

The install creates the folder. The helper or the service refuses to run if the folder is missing or fails the path rule. Nothing cleans it. Only root or SYSTEM can write it, so a file there came from an approved script.

On Linux this replaces the folder `/`, also for `claude-rc sudo`. The helper's `request` mode reads the folder from `elevate.json` instead of the fixed `"/"` in `elevate/main.go`.

### Node files and the elevate service

As in the CLI draft, including read access for the session accounts to the folder and to `elevate.json`, but not to `used\` or `work\`. There are three changes. The service reads no handles and calls no `DuplicateHandle`. It creates output pipes. The work folder is new. The service's connection protocol is the ticket line in and framed output out.

### Node service changes

- The shared core of the CLI draft: `WinSshControl` gets the `sudo` operation, the Windows platform wires in `SudoBroker`, and `WinInstances` accepts `sudoRequests` when the elevate service runs.
- The Windows skill deployment, which today installs only `ssh-access`, also installs `sudo-access` and the user-scope MCP entry when an instance has sudo on.
- On both systems, the node adds the MCP entry and the allow rule next to the skill.

### The tool server

`claude-rc mcp` is a new command of the CLI. It speaks MCP over stdio and uses the official TypeScript MCP SDK. It reuses the code of `cli/src/sudocmd.ts`: the control request, the nonce check and the message table. `sudocmd.ts` and the tool server share one module for the approval half. Each has its own run step.

### `claude-rc sudo`

- Windows: no `claude-rc sudo` front end. The command says that on Windows the `sudo` tool is the way.
- Linux: `claude-rc sudo` stays for a person at a terminal and for older sessions. The skill points the agent to the tool.

### The agent skill

`sudo-access` changes on both systems: call the `sudo` tool with the whole script and a reason, give the link to the owner, and read the result. It keeps the rules about absolute paths, closed stdin, script files and the 5632-byte limit. A Windows part says that the script is PowerShell and runs as SYSTEM without the session account's tools and settings. The skill gives the exact tool name `mcp__claude-rc__sudo`, because the tool is deferred and the agent must load it by name first (spike item 1). The Windows part also has the two script rules of the tool description (`$ErrorActionPreference = 'Stop'` and `exit $LASTEXITCODE`).

### Install, update and CI

As in the CLI draft, with the work folder added. The node update also refreshes the MCP entry and the allow rule. CI builds the Windows helper and tests the tool server.

### Go dependencies

The same open question as in the CLI draft. Both plans assume `golang.org/x/sys/windows` until the owner decides.

### Tests

- Go: version 2 script-form vectors (valid, missing key, extra key, wrong `shell`, wrong `cwd`, non-canonical JSON), the `-EncodedCommand` encoding, the work-folder check, and `request --script` from stdin on both systems.
- Go on a Windows runner: the path rule, the job kill when the client ends, the framed output, and the exit code.
- TypeScript: the tool server with a fake control socket and a fake helper or pipe (approval, refusal, expiry, output caps, progress messages), the expressions with version 2, skill and MCP-entry deployment, and the allow rule.
- End to end: the authentik harness with a version 2 script request.
- By hand on KIRSTATION4: install, one approved script, a refused ticket, a reused ticket, a call that runs longer than two minutes (background and notification), and a client that ends during a long script.

## Spike (task 0 of the plan)

These items decide whether the tool model works at all. They run on a node before other work.

1. A session that `claude remote-control` starts sees a server that `claude mcp add --scope user` installed. The test uses a throwaway server name and removes it afterward. It changes the account's Claude configuration, so it needs the owner's approval first.
2. A call that runs longer than two minutes moves to the background in a Remote Control session, and a task notification arrives when it ends. Record the Claude Code version on each node.
3. Claude Code sends a `progressToken`, and progress messages keep a call alive past the idle limit. Use `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=60000` to test in minutes.
4. Whether an MCP tool without an allow rule prompts in a Remote Control session, and whether the user-level allow rule removes the prompt.

If item 1 or 2 fails, the tool model does not work as designed, and the CLI draft is the fallback.

### Spike results (KIRSTATION4, 2026-12-04, Claude Code 2.1.336)

The spike used a throwaway server `rc-spike` with one tool `wait(seconds)`, installed with `claude mcp add --scope user`. The sessions "sudo spike" and "rc-spike-check" ran it. The server and its allow rule were removed afterward.

1. Passed. Headless `claude -p` sessions and a new Remote Control session ("rc-spike-check") listed `mcp__rc-spike__wait`. The tool was deferred: the agent loaded it with ToolSearch first, which costs one turn. The skill must name the tool exactly.
2. Passed. In the Remote Control session, a 150-second call returned after 120 seconds with: `MCP tool "rc-spike/wait" is still running after 120s. It was moved to the background as task kkh2c2kc1 ... To stop it, use TaskStop ... Note: it does not survive exiting this session.` The result came later as a task notification with `<status>completed</status>` and `waited 150 s`, which started a new turn.
3. Passed. Claude Code sent a `progressToken` (the request id). With `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=60000`, a 120-second call with progress every 20 seconds succeeded. The same call without progress failed after 60 seconds with `MCP server "rc-spike" tool "wait" sent no response or progress for 60s; aborting.` The server got no `notifications/cancelled`. It only saw its stdin close when the process ended, and Claude Code killed it. The design must not rely on a cancel message.
4. Not answered. No call prompted, with or without the allow rule, but the owner's settings use `defaultMode` `auto`, so the auto-mode check approved the calls. What a session in the default mode does is still unknown. The node keeps writing the allow rule, because it is harmless.

5. Stop. `TaskStop` on a background call sends `notifications/cancelled` with the request id at once (`{"requestId":3,"reason":"AbortError: The operation was aborted."}`). The tool result says that cancellations are fire and forget. The spike server ignored the cancel and ran to the end, so the server must act on it: the tool server ends the run when the cancel comes. On Windows it closes the elevate connection, and the service ends the job. On Linux it ends the helper and its process group. A stop after the idle limit sends no cancel (item 3), but regular progress prevents that case.
6. Session end. A background call "does not survive exiting this session". The tool server dies with the session. On Windows the service then ends the job. On Linux the tool server must make sure that the root process does not outlive it.

Not done: the Claude Code version on the Linux nodes.

Not tested: whether the MCP server process inherits the control variables of its instance (`CLAUDE_RC_SSH_CONTROL` and the others that the node sets). The spike sessions were not launcher instances with these variables. The tool server needs them. Task S1 of the plan tests this.

## Known limits

- The limits of the CLI draft that remain: the "(admin)" session, a bug in the elevate service runs as SYSTEM, the pipe-name race, the ticket race, no per-user tools, file contents not bound.
- The path rule covers the interpreter only. A script can call any program. The page shows each one by name.
- A subagent waits for the whole script.
- The output comes only at the end.
- The MCP entry reaches every session of the account, also those with sudo off. Those calls fail with a clear message.

## Calls made by the author (not yet agreed)

- The node installs the tool server at user scope with `claude mcp add`, next to the skill.
- The node writes the allow rule `mcp__claude-rc__sudo`, so the owner does not approve twice.
- Windows uses Windows PowerShell 5.1, which every Windows has, with `-ExecutionPolicy Bypass` and `-EncodedCommand`.
- The script reaches the helper on stdin on both systems.
- The work folder paths above. On Linux the work folder also replaces `/` for `claude-rc sudo`.
- `claude-rc sudo` stays on Linux for terminals and is not built on Windows.
- Each output stream keeps at most 1 MiB.
- Progress every 60 seconds.
- The official MCP SDK for the tool server.

## Open questions

- Go dependencies (shared with the CLI draft).
- Linux: how the root process ends when the tool server dies with the session (spike item 6). Two candidates are in `plans/2026-12-04-linux-sudo-tool.md`. The Linux move does not start before the owner picks one.
- Whether PowerShell progress output reaches stderr as `#< CLIXML` text. Task E6 of the plan tests it and tries `-OutputFormat Text` first.

## Left to the builder

- The framing of the output messages on the elevate pipe.
- The exact layout of the tool result text.
- The connection limit of the elevate service and the SYSTEM temp folder (as in the CLI draft).
- How `claude mcp add` is run as the account on each system.
