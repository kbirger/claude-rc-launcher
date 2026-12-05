# Composition root for the server: analysis (issue #147)

The composition root is the code that creates the long-lived objects and connects them.
This file is an analysis, not a design. No code changed.

## Answer in short

One composition root is possible for the shared server code. The platform folders keep their own wiring, because the lint lets only the entry points import them. The entry points give that wiring to the root through `PlatformDriver`.

I recommend level 2 below.

## Where objects are created today

### Composition root files

| File | Creates |
| --- | --- |
| `hubmain.ts` | update log, release lookups, session store and index, instance feed, push, SSH stores and service, sudo service, watchers, beat loop |
| `nodemain.ts` | node events, SSH wiring, updater, cloner |
| `app.ts` | session catalog, session index, node service, node instance feed, watch flags, hub events service, update tracker, and fallbacks for tests |

### Route files

| File | Creates |
| --- | --- |
| `sessions/api/session.ts` | `SessionCatalog` (fallback), `SessionBackground` |
| `sessions/api/permissions.ts` | `RuleEditor` |
| `instances/api/instances.ts` | `InstanceStarter`, `InstanceList`, `BackgroundSessions` |
| `hosts/api/forward.ts` | `HostAuditLog`, `HostListing`, `UpdateRecorder`, `DownloadRelay`, forward kit |
| `hosts/api/admin.ts` | `HostEnrollment` |
| `auth/api/oidc.ts` | `OidcLoginFlow` |
| `ssh/api/node.ts` | `NodeGrantManager`, `PendingSigns`, `ManagedKeyInstaller` |
| `ssh/api/hub.ts` | `SshTargetService`, `TargetLocks`, `UnlockParser` |

### Inside services

| Owner | Creates | Note |
| --- | --- | --- |
| `SessionCatalog` | `SessionChains`, `NameMemory` | They read and write state files |
| `HubInstanceFeed` | `InstancesStore`, `InstanceIndex`, beat loop, `WatchFlag` | It is a small composition root of its own |
| `NodeInstanceFeed` | `InstanceIndex`, `WatchFlag` | Same |
| `InstanceIndex`, `SessionIndex` | `PollSource` | A test can already replace it in `SessionIndex` |
| `SshService` | `MaintenancePlanner` | |
| `CloneJobs` | `CloneCleanup` | |
| `createCloner` | login manager, `CloneJobs`, `RepoLister` | A factory function |
| `NodeWatcherFleet` | `NodeClock`, `NodeCallbacks`, `PresenceBoard` | |
| `SudoService` | `SudoPending` | Private state |
| `ManagedKeyInstaller` | `AccountQueue` | Private lock. A test can already replace it |
| `LinuxInstances`, `WinInstances` | `ChangeLock` | Private lock |

### One object per host, instance or grant

`HostStreamWatcher` (with `RestartWindow`, `NodeLogMirror`, `ReconnectBackoff`, `SilenceGuard`), `LinuxSshControl` and `GrantAgent` are created while the process runs. The root cannot create them at start. It can only supply a factory (a function that creates one on demand).

### Platform folders

`createLinuxSsh`, `WinSshNode`, `linuxDriver` and `windowsDriver` create brokers, controls, instance backends and other platform parts.

### Out of scope

Objects for one operation stay where they are: parsers, an update run, a pinned folder, a settings file. A shared instance of these is wrong.

My search output stopped at 200 matches. The plan must repeat the search for each folder.

## Duplicates that exist today

The hub builds the forwarding routes twice, for the browser API and for the CLI API. As a result, it has two each of `HostAuditLog`, `HostListing`, `UpdateRecorder` and `DownloadRelay`. The code creates `BackgroundSessions` in four places.

I found no mutable fields in `BackgroundSessions` by reading it. A search found no collections or private fields in the four forwarding classes. The plan must read each class before it shares one instance.

## Three levels

### Level 1: wiring files and route files

The root creates all that `app.ts`, `hubmain.ts`, `nodemain.ts` and the route files create. Route factories receive ready objects and put them on the Hono context.

- Meets the acceptance criterion for most objects.
- Removes the duplicates and the test fallbacks.
- Services still create their own helpers.

### Level 2: level 1, plus helpers that do I/O or hold shared state

The root also creates `SessionChains`, `NameMemory`, the parts of both instance feeds, the poll sources, `MaintenancePlanner`, `CloneCleanup`, the cloner parts and the watcher fleet parts. The fleet receives a factory for `HostStreamWatcher`.

- Meets the criterion for each long-lived object that matters to a test or to behavior.
- Private locks and queues stay inside their owner. If two owners share one lock, behavior changes.
- Platform wiring stays in the platform folders.
- Risk: the fleet, the board and the callbacks refer to each other. The order of creation needs care.

### Level 3: no service creates a long-lived object

Level 2, plus the private locks and queues, the per-host and per-instance factories, and the platform wiring.

- The strictest reading of the criterion.
- Adds constructor parameters that production code never varies.
- The platform part needs a second root in each platform folder.

## How routes get their objects

Each router sets its own context variables with a middleware that creates nothing. Some code calls a router directly (`local.request("/node")` in `HostListing`, `router.request` in `ssh/api/local.ts`). Middleware on a parent app does not run for these calls.

Each feature declares the type of its own variables. A single shared type makes features depend on the root.

The existing `context.set("caller" as never, ...)` calls can get real types in the same work. This is optional.

## Cost

Direct callers in tests today:

| Call | Test files | Calls |
| --- | --- | --- |
| `createApp` | 11 | 36 |
| `createNodeApp` | 13 | 31 |
| `new SessionCatalog` | 8 | 27 |
| `sessionApi` | 2 | 6 |
| `hostsApi` | 3 | 4 |
| `new SshService` | 3 | 5 |
| `sshNodeApi` | 3 | 3 |
| `instanceApi` | 2 | 2 |

A test helper that uses the same builder as production keeps most test changes small.

The lint fails a function with more than 4 parameters or more than 60 lines. The root must be split into several functions and probably several files. `server/CLAUDE.md` names the top-level files, so new files need an update there. I did not test whether the layout lint accepts a new folder or file.

## Suggested order

1. Add the root and move the creation from `app.ts`, `hubmain.ts` and `nodemain.ts`.
2. Move the route files, one feature for each commit.
3. Move the helpers of level 2, one feature for each commit.

Each step keeps the tests green. No step changes behavior, except that duplicate objects become one.
