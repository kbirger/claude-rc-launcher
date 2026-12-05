# Session memory and process tree

Date: 2026-12-05. Status: draft, awaiting approval. Issue #142.

## Intent

The user wants to find tools that leak memory or use very much of it. The instance card shows one total (see `2026-12-04-live-instances-design.md`). It does not say which session or which tool holds the memory.

## Goals

- Each running session in a session list shows the memory of its process and all descendants. The number updates while the list is open.
- The session view shows the same total. Next to "Open in Claude" and the start and stop buttons, it has a button that opens a process tree dialog.
- Each tree node shows the process name, its target (see "The label"), its own memory and the total with its descendants. The dialog updates while it is open.
- Linux and Windows nodes both support this.
- A node reads memory only while somebody watches.

## Non-goals

- No history, growth column, graph, warning or limit. Only the latest numbers.
- No memory for a session that does not run.
- No action on a process (for example stop).

## Anti-goals

- A node never opens a connection to the hub.
- The page and the node stream never carry a full command line.
- A forged live session file must not show the processes of another user.

## Approaches

1. The dialog reads the tree on request, every 5 seconds. It is the smallest change. Each viewer causes reads.
2. A live stream for each open dialog. Viewers of one session share the work, and the dialog updates like the lists. It needs a new stream, a watch signal to the node and storage in the hub.
3. Send every tree with the session list. It needs no new route, but all viewers get all trees, and the list has a size limit of 900 KB.

The author recommended 1. The owner picked 2.

## What exists today

- Each running session writes `<home>/.claude/sessions/<pid>.json`. `server/src/sessions/live.ts` reads it.
- `server/src/platform/linux/memory.ts` and `platform/windows/memory.ts` give one total for each instance.
- `SessionIndex` scans while watched. Its `live` trigger runs every 3 seconds and its `all` trigger every 10 seconds.
- The hub opens one event stream to each node and beats a watch route every 20 seconds while a viewer is open (`HeartbeatLoop`, `WatchFlag`).

## Design

### Which processes belong to a session

The root is the process of the newest live file of the session. The tree is the root and all its descendants. A `claude` process that a session starts is part of that tree, and it also has its own total if it has its own session. Totals of two cards can therefore overlap.

Linux: the root and each descendant must run as the user of the instance. Do not skip processes in an instance unit cgroup, as `processAnon` does today, because server sessions live there. Memory is `RssAnon`.

Windows: each process must belong to the user of the node. The restricted and admin instances of a node are the same user, so this check does not separate them. The start time of the root must match `procStart` of the live file. A child that is older than its parent is a reused process id, so skip it. Memory is private bytes.

Each platform gives one reader that returns a flat list of `{ pid, ppid, name, target?, bytes }` for a root. The session total and the dialog both use it, so they agree. One read of the process table serves all sessions of one sample.

The reader is an interface in `sessions/`, with one file in each OS folder and a field in `PlatformDriver`. `sessions/` does not import `platform/`.

### The label

`name` is the file name of the program, from its first argument. If the process has only one argument, it can be a title that the process wrote. Then the node cuts it at the first space. If the name holds `@` or `=`, the node uses the short name from the kernel. The name has at most 80 characters.

`target` says what a launcher runs. Only launchers have one: `node`, `bun`, `bunx`, `deno`, `npm`, `npx`, `python`, `python3`, `uv`, `uvx`, `sh`, `bash`, `pwsh`, `powershell`. All other programs show the name only.

The rule fails closed. A missing target is better than a leaked value.

- Each launcher has a short list of flags without a value and of options that take a value. The node skips a known flag. It skips a known value option and its value. A value that starts with `-` gives no target.
- Any other option before the target gives no target. This includes an unknown option with `=` and every inline code option.
- `-m` of Python and `-File` or `-f` of PowerShell name the target.
- Only `bun`, `deno`, `npm` and `uv` have subcommands to skip, such as `run`. The node skips each one only where it is a subcommand. Shells have none.
- Windows PowerShell (`powershell`) takes a plain argument as a command, so only `-File` names a target.
- Only `node` can run the npm or npx script. The rules of npm or npx then apply.

The target must have one of these forms: a file name or the end of a path, a package with an optional scope and version, `name==version`, or a URL. All other text gives no target. Text with a space gives no target. A path in a `bin` folder becomes the program name. A path in `node_modules` becomes the package name. Another path becomes its last two parts. A URL keeps its scheme, host and last path part. The last part stays only if it has a file extension. The target has at most 80 characters.

This lowers the risk of showing a secret, but it cannot remove it. For example, a secret that is the first plain argument of a launcher and looks like a file name still shows.

The node makes the label. The full command line never leaves the node.

Linux reads `/proc/<pid>/cmdline`. Windows reads the command line with `NtQueryInformationProcess` (class 60). If this read fails, the process shows its name only.

### Session totals in the list

- `SessionRow` gets an optional `memory`, in bytes. It is absent if the session does not run or the read fails.
- `SessionIndex` reads memory only while active, on the `all` cadence. A `live` trigger keeps the last numbers.
- The compare ignores a memory move below 16 MB or below 5 percent, as `InstanceIndex` does. Share that rule.
- A read that takes more than 3 seconds does not delay the list.
- When the live overlay finds that a session no longer runs, it also removes `memory`.

### The tree stream

- Browser stream: `GET /api/process-trees/events?host=&instance=&session=`. The hub owns this route, so it is not under `/hosts`, where only forwarded routes live. It has its own `read` row in `server/src/roles.ts` and is not under `/cli/api`.
- The hub counts viewers for each (host, instance, session). While the count is above zero, it sends `POST /api/process-watch` with `{ instance, session }` to the node at once and then every 20 seconds. For `local` it calls the node part directly.
- The node route answers 204. It is not under `/instances/`. It goes into `WATCH_PATHS` in `hosts/api/handlers/nodeguards.ts`, so it writes no audit line. A watch ends 60 seconds after its last beat. A node holds at most 8 watches, and answers 429 above that.
- While watched, the node samples every 5 seconds. It emits a `processes` event on its existing event stream if the set of processes changed or a process moved by 1 MB. Each beat also sends the latest sample again, so a hub that reconnects gets it.
- The event is `{ instance, session, scannedAt, state, processes, truncated? }`. `state` is `ok`, `ended` or `error`. At most 200 processes go out, the largest first, with their ancestors. Totals include the processes that were cut.
- The hub keeps the latest event of each watched session and drops it with the last viewer. A new viewer gets it at once. A sample that differs only in `scannedAt` is not sent to viewers again.
- The hub stream sends one `tree` event for each change, with `status` set to `loading`, `ok`, `ended`, `error`, `offline`, `unsupported` or `busy`. A 404 from the watch route means `unsupported`, and 429 means `busy`.

### The web app

- The session card adds the total to its detail line, with `formatMemory`.
- The session view shows the total in its header, and a "Memory" button in the action row. The button shows for a running session, for all roles.
- The dialog uses the shadcn dialog. The session process is a total line above the tree. The tree starts with its children, with each branch closed. Children sort by total, largest first. A branch that the user opened stays open after an update. An open or close does not move the rows in view. (Changed after the first build, at the owner's request.)
- The stream is open only while the dialog is open and the tab is visible, with the helper that the session stream uses.
- The dialog says why it has no tree: loading, session ended, node offline, node needs an update, too many open trees, or read failed.

## Tests and docs

- Label rule: a table of command lines, including `--api-key VALUE`, `sh -c`, URLs with credentials and `npx -y package`.
- Linux reader with fake `/proc`: tree, other user, cgroup of an instance unit, process that goes away.
- Windows tree with a fake snapshot, in a `.win.test.ts` file listed in `test:win`.
- Node: totals only while active, threshold, watch expiry, limit of 8, resend on a beat.
- Hub: viewer count, beat start and stop, store, statuses, role row.
- Web: card text, dialog states, stream open and close, tree order.
- Update `docs/api.md`, `docs/web-ui.md`, `docs/multi-host.md` and `docs/session-files.md`.

## Checks by hand

- Compare the tree of a real session with `ps` on aihub.
- Run on the Windows node. The writer cannot test the Windows calls.

## Left to the builder

File and class names, and the layout inside a tree row.

## Calls by the writer

The owner did not decide these.

- Users with the `read` role see names and targets.
- Only launchers show a target, and the skip rules above apply.
- The intervals (5 and 20 seconds), the limits (8 watches, 200 processes, 80 characters) and the 1 MB step.
- The total also shows in the session view header.
- Overlapping totals for a session inside a session.
- No CLI change, although the project rule asks for CLI support in each node feature. `claude-rc` has no session command today.
