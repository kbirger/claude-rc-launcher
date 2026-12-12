# Windows sudo: the two plans compared

Status: 2026-12-04, for the owner. Neither design is approved. The two plans are:

- CLI model: `2026-12-04-windows-sudo-cli.md`, from the design `specs/2026-12-04-windows-sudo-design.md`.
- Tool model: `2026-12-04-windows-sudo-tool.md`, from the design `specs/2026-12-04-sudo-tool-design.md`.

Tasks with the same id have the same text in both plans, unless the task says "Differs from the CLI plan".

## The same in both

C1 (Go split by platform), C2 (shared token check), C5 (sudo op on the Windows control pipe), C6 (SudoBroker on Windows and the setting gate), E1 (configuration and caller), E2 (path rule), E4 (pipe server), E5 (job object), I2 (node update), I3 (CI and release). These are 10 of the 18 tasks of the CLI plan. E3 and I1 differ only in a few fields.

## Tasks that differ

| Task | CLI model | Tool model |
| --- | --- | --- |
| S0 | none | Spike in a Remote Control session: the MCP entry loads, the call moves to the background, progress keeps it alive, the permission prompt. Needs the owner's OK to touch the `kir` Claude configuration. |
| C3 | v2 with `prog` and `cmdline`, a command-line join, `.exe` only | v2 with `shell` and `script`, `-EncodedCommand`, no join |
| C4 | page shows program and command line | page shows the script with line numbers |
| E3 | audit holds `prog` and `cmdline` | audit holds `shell` and the script hash |
| E6 | copies the client's stdout and stderr with `DuplicateHandle`, refuses a console | creates its own pipes and relays framed output |
| F1 | `claude-rc sudo` on Windows, handle values through `bun:ffi` | shared approval module (refactor of `sudocmd.ts`) |
| F2, F3 | none | tool server `claude-rc mcp` with the MCP SDK, output cap and progress; node installs the MCP entry and the allow rule |
| FS | skill explains the CLI on Windows | skill explains the tool |
| I1 | elevate folder | elevate folder plus the work folder |
| H1 | hand checks with `claude-rc sudo` | hand checks with the tool, including the background move |
| S1 | none | Check that the tool server inherits the control variables of the instance. Not yet run. |
| L1 to L3, H2 | none | Linux moves to the tool. Since 2026-12-04 this is its own plan, `2026-12-04-linux-sudo-tool.md`, and it waits for a design decision. |

## Size

- CLI model: 18 tasks, all on Windows.
- Tool model: 22 tasks for Windows (with the spike S0, which is done, and the check S1), and 4 more for Linux in the Linux plan.

The tool model is larger by the tool server, its deployment and the spike. It is smaller in E6, the hardest Windows task: no handle copy across processes of different rights.

## Open unknowns

- CLI model: whether `DuplicateHandle` works from a LocalSystem service on a restricted client. The high-integrity test was not run (2026-12-04). The permission check of "sudo spike" refused to send an admin session the commands to run code that a restricted session compiled, and "elevated-spike2" refused to run it. A high-integrity result would not prove the LocalSystem case anyway. If the CLI model is picked, the owner starts the test server by hand in an elevated PowerShell before task E6. If it fails, E6 needs a new design.
- Tool model: spike S0 ran on 2026-12-04 and passed its two deciding items. A Remote Control session loads the user-scope server, and a long call moves to the background with a notification at the end. Progress keeps a call alive. `TaskStop` sends a cancel, so the tool server can end the script. Open: whether a session in the default permission mode prompts (the owner's sessions use auto mode). Details in the spike results of the tool design.
- Both: the Go dependency (`golang.org/x/sys/windows` assumed). The owner has not decided.

## A gap found in both designs while planning

Both designs give `C:\ProgramData\claude-rc-elevate` to SYSTEM and Administrators only. A restricted session has Administrators as deny-only, so `claude-rc-elevate.exe request` could not read `elevate.json`. Both designs and both plans (task I1) now give the session accounts read access to the folder and to `elevate.json`, not to `used\` (or `work\`).

## Found in review of the tool plan

- On Linux the node runs as root and writes the allow rule into the account's `~/.claude/settings.json`. The plan requires the `ownerUid` guard of `SettingsFile`, so a link to a file of another owner is refused (tasks F3 and L3).
- Windows PowerShell 5.1 writes redirected output in the OEM code page. The elevate service converts it to UTF-8 before it sends it (task E6).

## Changes of the second review (2026-12-04)

- Encoding: the first version let the tool server decode the code page. `TextDecoder` of Bun 1.4.4 refuses `ibm850`, `cp850`, `ibm437` and `cp437`, so the conversion moved into the Go service.
- New task S1: spike S0 did not test that an MCP server process of a Remote Control session inherits the control variables of the instance. The tool server needs them. S1 runs before F2 and needs the owner's OK.
- F3: the MCP entry holds the absolute path of `claude-rc`, a stale path is replaced, and the node removes the entry and the allow rule when sudo goes off for the last instance of an account.
- FS and F2: the skill and the tool description give the exact tool name, `$ErrorActionPreference = 'Stop'` and `exit $LASTEXITCODE`.
- E6: a test for `#< CLIXML` text on stderr, with `-OutputFormat Text` as the first fix to try. That flag is not tested yet.
- H1: checks for `TaskStop`, for a session in the default permission mode, and for the removal.
- The Linux phase left the Windows plan. It needs a design decision on how the root process ends with the tool server.
