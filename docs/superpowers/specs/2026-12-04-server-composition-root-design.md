# Server composition root and dependency injection (issue #147)

Status: approved by the owner. The analysis is in `2026-12-04-server-composition-root-analysis.md`.

## Intent

The composition root is the code that creates the long-lived objects and connects them. Today that creation is spread over the wiring files, the route files and many services. After this work, one part of the code does it.

Issue #147 asks for the dependency injection of Hono. Hono's context exists only during a request, so it covers only the routes. The rest of the server gets its dependencies through constructors.

## Goals

- The composition root creates each long-lived object that level 2 covers (see "Scope").
- The hub builds one instance of each object that the browser API and the CLI API share.
- Creation starts nothing. A test can build a hub or a node without a running timer.
- Level 3 stays an addition, not a rework.
- The tests lose the cases that injection makes unnecessary.

## Non-goals

- Level 3: private locks and queues, per-instance and per-grant factories, and a root inside each platform folder.
- A change of behavior, apart from the removal of duplicate objects.
- Types for the existing `context.set("caller" as never, ...)` calls.
- Changes to `cli/`, `web/` or the one-shot subcommands such as `nudge-send`.

## Anti-goals

The work fails in these cases, even when the tests pass.

- A class outside the root receives the whole set of objects (a service locator).
- Two owners share a lock or a queue that they did not share before.
- A test is removed and no other test covers its behavior.

## Constraints

- The Linux binary holds no Windows code. Only the entry points import a platform folder.
- `shared/` imports nothing outside `shared/`. A feature imports another feature only through its `index.ts`.
- A function has at most 4 parameters and 60 lines.
- The Windows node keeps feature parity with the Linux node.
- Some code calls a router directly (`local.request`, `router.request`). Middleware on a parent app does not run for these calls.

## Approaches

| Approach | Trade-off | Result |
| --- | --- | --- |
| Plain TypeScript | No dependency. A missing argument fails to compile. The root is longer | Chosen |
| InferDI core | Typed container with cleanup. No start hook. Young package with one npm maintainer | Not chosen |
| Reflection-based container | Automatic wiring. Needs decorators or annotations. Our `deps` objects do not fit | Not chosen |
| Hono context only | Matches the issue text. Does not reach background work | Used for routes only |

The owner approved the approach and the three rules below. The choice of plain TypeScript over InferDI was my recommendation. Say if you want InferDI.

## Scope: level 2

The root creates:

- all that `hubmain.ts`, `nodemain.ts` and `app.ts` create today
- all that the route files create today
- these helpers of services: `SessionChains`, `NameMemory`, the parts of both instance feeds, the poll sources, `MaintenancePlanner`, `CloneCleanup`, the cloner parts, `NodeClock`, `NodeCallbacks`, `PresenceBoard`
- a factory for `HostStreamWatcher`, which the fleet calls for each host

Private locks and queues stay in their owner: `ChangeLock`, `AccountQueue`, `SudoPending`. Objects for one operation stay where they are.

The lists come from a search that stopped at 200 matches. The plan repeats the search folder by folder.

## Rules

1. A constructor takes each helper that this work moves as a required value, with no hidden default.
2. Each feature has its own wiring function. It takes the few objects that it needs from other features and returns what it built.
3. The platform driver offers factories only. `instances`, `clientVersions` and `backgroundPlatform` become factories.

For rule 3, the root calls each factory once. A second call to a factory throws an error, because a second `instances` call on Windows creates a second process backend. Parts that the driver shares between its own factories, such as `sshBridge`, stay inside the driver.

`index.win.ts` uses the instances to restore them at start and to close them at exit. It gets the same object from the result of `startNode`. If SIGTERM arrives before `startNode` returns, no object exists yet, and the shutdown must accept that.

## Structure

### Wiring files

The wiring goes into a new folder, `server/src/dependency-injection/`, with one lowercase file for each feature and a hub part and a node part. This changes three things:

- `COMPOSITION_ROOT` in `scripts/eslint/serverlayout.js`
- `server/test/eslint-layout.test.ts`
- `server/CLAUDE.md`

I did not test that the lint accepts this folder. The plan tests it first.

`hubmain.ts` and `nodemain.ts` keep the server start: certificate, listener and log lines.

### Creation and start

Creation can load state, so it stays asynchronous: the hub key, the host registry, the update record and the update history.

Creation starts no timer, network connection or process. A subscription to another object in memory is allowed in a constructor, if the constructor and the callback create no object that the root must own. Plain data, such as a list entry or an event, is allowed. The plan reads each such callback.

### Typed test replacements

A test must be able to replace a dependency, and a wrong replacement must fail to compile.

- A dependency is typed by what its user calls: an interface or `Pick<SomeClass, "method">`. A class type with private fields cannot be replaced by a plain object without a cast.
- Each wiring function accepts optional replacements, typed as a `Partial` of what it creates. It uses a replacement instead of creating that object, so later objects receive it.
- A replacement that this work adds uses no `as never` and no `as unknown as`.
- `bun run typecheck` covers the test files, because `tsconfig.json` includes all of `server`.

Existing casts that this work does not touch stay.

These starts happen at creation today and must move to the start step:

| Place | Work that moves |
| --- | --- |
| `HubInstanceFeed` and `NodeInstanceFeed` constructors | `index.start()`. Each class gets a `start` method |
| `composeSessions` in `hubmain.ts`, `sessionIndexFor` in `app.ts` | `index.start()` |
| `createNodeWatchers` | `fleet.start()`. The method exists already |
| `composeUpdates` | The release lookup that fills the cache |

`reconcileHub` and `markStaleRunning` write state before the first request. They stay in the asynchronous creation, after the listeners of the record.

This table comes from a search of the main classes. The plan searches each class that the root creates.

### Start and stop

A small class in `shared/` holds an ordered list of parts. The start order and the stop order are stated separately, because the stop order of the hub is not the reverse of its start order.

These orders must stay:

- A subscriber of a session index subscribes before the index starts.
- The hub settles its update record before the first request.
- The SSH parts start before the listener.
- The daemon unit refresh runs in the background, and the SSH stop waits for it.
- The hub stops in the order of `hubStopSteps`.

The node does not stop its session index or its feed today. This work keeps that.

### Routes

Each route factory receives ready objects. Its router puts them on the context with its own middleware, which creates nothing. Handlers read them from `context.var`. Each feature declares the type of its own variables. No variable is named `c`: the Hono context is `context`.

Route handlers are not written in router files. They live in their own modules under `api/handlers/`. A router file only sets the context variables and connects each path to a handler. A lint rule that is planned separately will enforce this.

### Cycles

`GrantStore` and `SshService` need each other. The root connects them after both exist, as `composeSsh` does today.

### Tests

`createApp` and `createNodeApp` lose their fallbacks. A test helper in `server/test/` uses the same wiring functions as production and accepts replacements. The helper starts what it builds, because many tests expect a running session index. A test of the creation step asks for no start.

The Windows tests do not run on Linux. The `windows` job in CI runs `test:win`, so a pull request must pass that job before a merge.

## Order of work

Each step keeps `test`, `typecheck`, `lint` and `web check` green.

1. Add the folder, the lint entry and the start and stop class.
2. Change the platform driver to factories.
3. Move the creation from `hubmain.ts`, `nodemain.ts` and `app.ts`.
4. Move the route files, one feature for each commit.
5. Move the helpers of level 2, one feature for each commit.
6. Review the tests.
7. Create a GitHub issue for level 3. This work closes #147.

## Step 6: review the tests

Find and remove two kinds of tests.

1. Tests that run permutations on a parent unit only to cover its integration with a sub unit that is now injected.
2. Tests that become identical to a sibling test when the dependency is injected and can be a mock.

These guards are my proposal:

- Before a removal, make sure that the sub unit has its own test for each behavior. If it does not, move the case there.
- Keep at least one test of each parent with the real sub unit, so that the connection stays covered.
- Compare `bun test --coverage` before and after. Explain each lost line.
- Put the removals in their own commits. The pull request lists each removed test and the test that covers it.

## Left to the builder

- Names of the wiring files, functions and variable types.
- The API of the start and stop class.
- Which tests use a mock and which use the real object.
