# Live instance list with memory

Date: 2026-12-04. Status: draft, waits for approval.

## Intent

The cards of the instance list show how much memory each instance uses. The numbers and the list update without polling. Today the browser reads the instance list every 5 seconds, and the hub forwards each read to the node.

A reason to watch memory: on 2026-11-16, an instance on aihub was killed because the host ran out of memory.

## Goals

- Each running instance card shows one memory number, for example `1.2 GB`. It includes the background sessions of the instance.
- A change in the list or a noticeable change in memory reaches an open page within a few seconds.
- A node samples often only while a visible browser shows instances.
- More open tabs do not add load on a node.
- `claude-rc` shows memory in its instance list.
- Linux and Windows nodes both report memory.

## Non-goals

- No history, graph, warning or limit.
- No memory for each session.
- The memory of the Claude daemon process counts for no instance.
- The disk swap of a process is not counted on Linux.

## Anti-goals

- A node never opens a connection to the hub (decided 2026-11-10).
- Watching instances does not put the session scan into its fast mode.
- The card does not show the systemd `MemoryCurrent` total. It includes file cache. On one aihub unit it was 16.3 GB, while the process memory was 8.1 GB.

## Approaches

1. Add a field to the instance list and keep the 5 second poll. It is small, but each tab adds reads.
2. Push only memory on a new stream, and keep the poll. The cards then have two sources that can disagree.
3. Push the whole instance list, with memory. There is one source, and more tabs add no load on a node.

The owner picked approach 3.

## Data

`Instance` gets an optional field `memory`, in bytes. If the node cannot read the value, the field is absent and the card shows no memory. A paused instance has no field. `GET /instances` stays a plain array.

`list()` does not read memory, because session scans and the SSH code call it often. `Instances` gets a separate method, which every backend must have:

```ts
memory(background: Map<string, BackgroundProcess[]>): Promise<Map<string, number>>;
```

The argument holds the process id and the start time of each background session, by instance. The result is the memory of each instance. An instance that is paused or cannot be read has no entry. On Linux, a background process counts only if it runs as the user of the instance. On Windows, it counts only if its start time matches the live file. A read that fails or takes more than 3 seconds shows the last numbers for at most 30 seconds. Only `InstanceIndex` and the `GET /instances` route call it and merge the result.

## Background sessions

- The node reads the live session files in the home of each instance user, which `claudeHome(id)` gives.
- A background session is a live entry with `kind: bg` that passes the start time check. The node does not run `claude agents`.
- A session belongs to the instance whose folder lookup finds its transcript. This is the lookup that the session list uses (`scan` with one session id). If two instances find it, only the first by id counts it.
- `sessions/index.ts` exports the lookup of session ids and process ids. The platform folders receive only process ids.

## Memory on Linux

The number is process memory (anonymous memory, not backed by a file).

- Unit part: `LinuxInstances.memory` asks `systemctl show` for `ControlGroup` and `ActiveState`. Read `anon` from `/sys/fs/cgroup<group>/memory.stat`.
- Background part: for each background process id of the instance, add `RssAnon` from `/proc/<pid>/status` of the process and its descendants.
- Skip a process that is in the cgroup of an instance unit, because the unit part already counts it. Count each process once.
- The background part is approximate, because processes can share memory pages.
- On a host without cgroup v2 memory accounting, the field is absent.

## Memory on Windows

The number is private bytes (`PrivateUsage`). This includes private memory that Windows moved to the page file, so it can be higher than the same load on Linux.

- Read it with `bun:ffi`, as `platform/windows/token.ts` calls the Windows API. Do not start PowerShell for a sample.
- For each sample, take one Toolhelp32 process snapshot. Add the processes below the PID that `WinInstances` holds. A child that started before its parent is a reused PID, so skip it.
- Add the background sessions in the same way as on Linux. Skip processes that the instance tree already holds.
- A process whose parent ended is missed. A Job Object (a Windows group of processes) catches it, but it needs a change to how processes start.

## The node

A new `InstanceIndex` works like `SessionIndex`: single flight, compare, combine, emit. It uses `PollSource`.

- While watched, it reads the list every 5 seconds. Without a viewer, it reads every 5 minutes.
- A successful non-GET request under `/instances/*` triggers it at once, next to the session index.
- `scannedAt` is the time when a scan starts, not when it ends.
- It sends an event if any field other than memory differs. For memory alone, it must move by 16 MB and 5 percent from the last event.
- The event is `instances` with `{ scannedAt, instances }`. `NodeEvents` keeps the last one, and the node stream `snapshot` gets an `instances` field.
- `POST /api/instance-watch` marks the node as watched for 60 seconds. It is not under `/instances/`, because each request there starts a session scan. Add its exact path to the audit log exception.

## The hub

- The node watcher gets `onInstances`. A node that is online but sends no `instances` in its snapshot gets the status `unsupported`. A new `InstancesStore` keeps the last list of each host and combines it with presence, as `SessionsStore` does. The hub has its own index for `local`.
- `GET /api/instances/events` is the browser stream, with the role `read`. It sends `snapshot` and then `host` events. It is not mounted under `/cli/api`.
- `createBeatLoop` takes the route as a setting. A second loop runs while an instance stream is open.

## The web app

- `connectInstances` works like `connectSessions` and writes `["instances", host]` into the query cache.
- `instancesQuery` keeps its HTTP read and loses its 5 second refetch. The read still serves the first load, pull to refresh and the refresh after a start or stop.
- A stream list that is older than the last HTTP read is dropped. Without this rule, a stopped instance can come back for a moment.
- For this rule, the node adds a response header with the time when the read started, by the node clock. The array shape stays. `forward` in `hosts/api/forward.ts` passes only status and body today, so it must also pass this header.
- If the host status in the stream is `offline` or `error`, the list shows the error. For `unsupported`, it shows no error.
- Uptime uses a clock of the page, not the time of the last read.
- A stop error stays until the next list change or 10 seconds, whichever is first.
- The card adds the memory number to the line that holds the user and the uptime.

## Older nodes

A node without this change gets the status `unsupported`. The page loads its list over HTTP and keeps a 30 second refetch. Its cards show no memory.

## Tests and docs

- Node: compare and threshold, triggers, heartbeat window, snapshot field. A heartbeat starts no session scan.
- Linux: parse `memory.stat` and `status`, add background processes, no double count.
- Windows: the process tree sum with a fake snapshot, in a `.win.test.ts` file listed in `test:win`.
- Hub: store, stream, beat loop, role row.
- Web: stream client, old-list rule, card text.
- Update `docs/api.md`, `docs/web-ui.md`, `docs/multi-host.md` and `docs/cli.md`.

## Checks by hand

- Start a real background session. Make sure that the card counts it once. This session saw no running background session, so this is not proven.
- Run the build on the Windows node. The writer cannot test Windows.
- Time one sample on aihub with all instances.

## Calls by the writer

Check these, because the owner did not decide them.

- Windows: a process snapshot, not a Job Object.
- Intervals of 5 seconds and 5 minutes, and a threshold of 16 MB and 5 percent.
- A 30 second refetch for older nodes, and 10 seconds for a stop error.
- The time of an HTTP read in a response header.
