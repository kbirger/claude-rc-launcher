# Server Dependency Injection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One composition root creates the long-lived objects of the server, and each class and route receives what it uses (level 2 of issue #147).

**Architecture:** Wiring functions in `server/src/dependency-injection/` create objects and start nothing. `shared/Lifecycle.ts` starts and stops the parts in stated orders. Routes receive ready objects and put them on the Hono context. Everything else uses constructor injection.

**Tech Stack:** Bun, TypeScript, Hono 4. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-04-server-composition-root-design.md`

## Global Constraints

- No behavior change, except that duplicate objects become one.
- Two backends exist. The SSH wrapper (`sshNode.instances`, `broker.ssh.instances`) goes to every HTTP route and to the hub `NodeInstanceLister`. On a node it also goes to the session index and the instance feed, as today. The base backend of the driver goes to the cloner, the daemon refresh, the SSH factory, and the hub session index and instance feed. The shared `BackgroundSessions` gets the base backend, because it only reads.
- The release lookup and the daemon refresh are never awaited at start. Their `start` returns `void`.
- No class outside `dependency-injection/` receives the whole set of objects.
- Creation starts no timer, network connection or process. A constructor subscription is allowed only if neither it nor its callback creates an object that the root must own.
- A constructor takes each moved helper as a required value, with no hidden default.
- A dependency is typed by what its user calls: an interface or `Pick<Class, "method">`.
- A wiring function takes `replace: Partial<its result>` and uses a replacement instead of creating that object.
- A replacement that this work adds uses no `as never` and no `as unknown as`.
- Private `ChangeLock`, `AccountQueue` and `SudoPending` stay in their owners.
- The node does not stop its session index or instance feed.
- Max 4 parameters and 60 lines for each function. Names have two characters or more. Never name a variable `c`: the Hono context is `context`.
- A router file holds no route handler. Handlers and route middleware live under `api/handlers/`.
- Only `index.ts` and `index.win.ts` import a platform folder.
- Edit code with Serena. Run `export PATH=$HOME/.bun/bin:$PATH` first.
- "Verify all" means: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. All pass.
- Never stage `.claude/settings.json`. Do not push without a request.

## Review Focus

1. A direct call such as `local.request("/node")` or `router.request(...)`: the handler still finds its objects (Task 6).
2. Routers mounted at `/` share one context: each router sets every variable that its handlers read, under a name that no other router uses (Task 6).
3. A second call of a driver factory: it throws and creates nothing (Task 2).
4. The browser API and the CLI API share forwarding objects: an update from one mount is recorded once (Task 7).
5. A part with a `start` or `stop` that no order names: the `Lifecycle` constructor throws (Task 1).
6. A release lookup that never answers: the hub still starts and listens (Task 5).
7. An instance with SSH requests on, started through the API: its socket exists before the answer (Task 8).

Before Task 1, run Verify all on the untouched branch and record each failure.

---

### Task 1: Folder, lint rule and Lifecycle

**Files:**
- Create: `server/src/shared/Lifecycle.ts`, `server/test/shared/Lifecycle.test.ts`
- Modify: `scripts/eslint/serverlayout.js`, `server/test/eslint-layout.test.ts`, `server/CLAUDE.md`

**Interfaces:**
```ts
export interface Part { start?(): void | Promise<void>; stop?(): void }
export class Lifecycle<Name extends string> {
  constructor(plan: { parts: Record<Name, Part>; startOrder: readonly Name[]; stopOrder: readonly Name[] });
  start(): Promise<void>; // awaits each in turn
  stop(): void;           // synchronous, in stopOrder
}
```

- [ ] Write the failing tests.

```ts
test("starts and stops in the two stated orders", async () => {
  const log: string[] = [];
  const part = (name: string) => ({ start: () => void log.push(`+${name}`), stop: () => void log.push(`-${name}`) });
  const life = new Lifecycle({ parts: { a1: part("a1"), b1: part("b1") }, startOrder: ["a1", "b1"], stopOrder: ["a1", "b1"] });
  await life.start();
  life.stop();
  expect(log).toEqual(["+a1", "+b1", "-a1", "-b1"]);
});
test("refuses a part that no order names", () => {
  expect(() => new Lifecycle({ parts: { a1: { stop() {} } }, startOrder: [], stopOrder: [] })).toThrow("a1");
});
```

- [ ] Add to `eslint-layout.test.ts`: a file `server/src/dependency-injection/hub.ts` passes with an import of `../ssh/api/hub` and with `import type` from `../platform/driver`. It fails with an import of `../platform/linux`. A feature file fails with an import of `../dependency-injection/hub`.
- [ ] Run both test files. Expected: FAIL.
- [ ] Implement `Lifecycle`. In `serverlayout.js`, treat files below `dependency-injection/` as composition root for rules (a) to (d), apply (i) and (j) to them, and refuse imports of the folder from files outside the composition root. Keep `COMPOSITION_ROOT` usable as the `files` globs in `eslint.config.js` (add `server/src/dependency-injection/*.ts`), and adjust the two loops in the layout test that treat each entry as a file.
- [ ] Describe the folder in `server/CLAUDE.md` under "Source layout".
- [ ] Verify all, then commit `refactor(server): add the dependency-injection folder and Lifecycle`.

### Task 2: Driver factories

**Files:**
- Create: `server/src/shared/once.ts`, `server/test/shared/once.test.ts`
- Modify: `platform/driver.ts`, `platform/linux/index.ts`, `platform/windows/index.ts`, `nodemain.ts`, `hubmain.ts`, `index.win.ts`, `test/testdriver.ts`, every test that overrides these fields

**Interfaces:**
```ts
export function once<Value>(name: string, make: () => Value): { create(): Value; current(): Value };
// a 2nd create() throws `${name} was already created`; current() throws `${name} is not created yet`
export interface PlatformDriver<Backend extends Instances = Instances> {
  instances(): Backend;
  clientVersions(): ClientVersionsLookup;
  backgroundPlatform?(): BackgroundPlatform;
  // other members unchanged
}
startNode<Backend>(cfg, deps): Promise<{ port; fingerprint; instances: Backend; stop() }>
```

- [ ] Write the failing test: `once("instances", make).create()` calls `make` one time, a second `create()` throws "instances was already created", and `current()` returns the same object.
- [ ] Implement `once` and the factories. Driver members that need the backend (`identityFor`, the Windows `backgroundPlatform`) read it with `current()`. `sshBridge` stays in the driver closure.
- [ ] `startNode` and `startHub` call each factory one time and pass the result on.
- [ ] `index.win.ts` calls `restore()` and `close()` on `running.instances`. `shutdown` uses `running?.instances.close()`.
- [ ] Verify all, then commit `refactor(server): make the platform driver offer factories`.

### Task 3: Move starts out of creation

**Files:**
- Modify: `instances/HubInstanceFeed.ts`, `instances/NodeInstanceFeed.ts`, `app.ts`, `hubmain.ts`, `hosts/nodewatcher.ts` and its importers
- Test: `test/instances/HubInstanceFeed.test.ts`, `NodeInstanceFeed.test.ts`

**Interfaces:** both feeds get `start(): void`.

- [ ] Search every class that the root creates for work at creation: `grep -rnE "\.start\(|setTimeout|setInterval|fetch\(" server/src`. Add each constructor or factory hit to this task.
- [ ] Write the failing test for each feed: with an `Instances` fake that counts `list()` calls, construction gives 0 calls, and after `start()` the count is above 0.
- [ ] Add `start()`, and call it where the feed is built today.
- [ ] `hubmain.ts` builds `new NodeWatcherFleet(...)` and calls `start()` itself. Move `createNodeWatchers` into `server/test/hosts/` as a test helper.
- [ ] Read each constructor subscription callback (`InstancesStore`, `SessionsStore`, `HeartbeatLoop`, `NodeUpdateTracker`) against the subscription constraint. Record the result in the commit message.
- [ ] Verify all, then commit `refactor(server): start nothing in constructors`.

Before Task 4, repeat the object search for each folder of `server/src`: `rtk bypass grep -rnE "\bnew [A-Z]\w*|\bcreate[A-Z]\w*\(" server/src/<folder>`. Classify each hit as level 2, level 3 or one operation. Add each new level 2 hit to its task. Known: `new StoreStream` behind `sessionsStream` and `instancesEvents` (Task 6).

### Task 4: Node wiring

**Files:**
- Create: `dependency-injection/node.ts`, `sessions.ts`, `instances.ts`; `server/test/wiring.ts`; `server/test/dependency-injection/node.test.ts`
- Modify: `nodemain.ts`, `app.ts`, tests that call `createNodeApp`

**Interfaces:**
```ts
loadNode(cfg: Config, deps: NodeDeps): Promise<LoadedNode>   // async only: certificate, dirOwner
assembleNode(loaded: LoadedNode, replace?: Partial<NodeParts>): NodeParts   // sync, starts nothing
// NodeParts: { app: Hono; lifecycle: Lifecycle<...>; instances; events; catalog; sessionIndex; instanceFeed; sshNode }
createNodeApp(parts: NodeAppParts): Hono   // mounts only, creates no service
testNodeApp(options: <today's NodeAppDeps>): Hono   // sync: assembleNode, then sessionIndex.start() and instanceFeed.start()
```

- [ ] Write the failing test: `assembleNode` calls neither `setTimeout`, `setInterval` (spies on `globalThis`) nor `instances.list`.
- [ ] Move `sessionCatalogFor`, `nodeSessions`, `mountInstanceFeed`'s creation, the `WatchFlag`, `NodeService`, the cloner and the updater into the wiring. `app.ts` keeps mounting.
- [ ] `startNode` runs: create, `lifecycle.start()`, listen. Start order: session index, instance feed, SSH, daemon refresh. The daemon refresh part has a `void` start, and the wiring keeps its promise for the SSH stop. The owner decided that the node keeps its index and feed running, so register both as start-only parts (`{ start: () => sessionIndex.start() }`). Stop order: SSH only, after the daemon refresh settles, with `stopServer` first in `nodemain.ts` as today.
- [ ] Point the tests that call `createNodeApp` at `testNodeApp`.
- [ ] Verify all, then commit `refactor(server): wire the node in dependency-injection`.

### Task 5: Hub wiring

**Files:**
- Create: `dependency-injection/hub.ts`, `updates.ts`, `ssh.ts`, `sudo.ts`, `hosts.ts`, `auth.ts`, `push.ts`; `server/test/dependency-injection/hub.test.ts`
- Modify: `hubmain.ts`, `app.ts`, `server/test/wiring.ts`, tests that call `createApp`

**Interfaces:**
```ts
loadHub(cfg: Config, deps: HubDeps): Promise<LoadedHub>   // async only: hub key, web files, dirOwner, registry, record, history, reconcile
assembleHub(loaded: LoadedHub, replace?: Partial<HubParts>): HubParts   // sync, starts nothing
createApp(parts: HubAppParts): Hono   // no `??` fallbacks
testHubApp(options: <today's Deps>): Hono   // sync: assembleHub, then starts the session index and the instance feed
```
Each feature file exports `<feature>Parts(deps, replace?)`.

- [ ] Write the failing test: `assembleHub` calls no `setTimeout`, `setInterval`, `Bun.serve` or `fetch`, and `await parts.lifecycle.start()` starts the session index.
- [ ] Move the `compose*` and `create*` functions of `hubmain.ts` and the creation in `app.ts` into the feature files. Keep the `GrantStore` and `SshService` hook. `reconcileHub` and `markStaleRunning` stay in creation, after the record listeners.
- [ ] Start order: session index, instance feed, node watchers, release lookup, local SSH, daemon refresh, announce `local` online. Stop order: exactly the order of `hubStopSteps`; `stopServer` stays last in `hubmain.ts`.
- [ ] The release lookup and daemon refresh parts have a `void` start. Write the test: with a replaced release lookup that never resolves, `lifecycle.start()` resolves.
- [ ] Write a test that records the stop calls of fake parts and compares them with that order.
- [ ] Keep the public exports of `hubmain.ts` that tests import (`sshHostClient`, `buildHostClients`, `presenceLogger`, `stepWriter`), or update their imports.
- [ ] Verify all, then commit `refactor(server): wire the hub in dependency-injection`.

## Rules for the route tasks (6 to 8)

Each router builds `new Hono<{ Variables: <Name>Variables }>()`, and sets the variables in its own `use("*")` middleware that creates nothing. Handlers read `context.var`. Variable names carry the feature, such as `instanceStarter`. The factory in `dependency-injection/` creates the objects.

Move every handler out of the router file into `<feature>/api/handlers/<router file name>.ts`. Split a module by topic if the router has several, such as `hosts/api/sessionRoutes.ts`. The handler module declares `<Name>Variables` and exports each handler typed as `Handler<{ Variables: <Name>Variables }>`. Route middleware (for example `auditWrites` and `needSetUp`) moves with the handlers. The injection middleware stays in the router, which imports the type from the handler module. A router file keeps only the injection middleware, the mounts, the paths and `onError`. A handler module never imports its router. This step does not add the planned lint rule.

### Task 5a: Let the layout rules see handler modules

**Files:** `scripts/eslint/serverlayout.js`, `server/test/eslint-layout.test.ts`, `server/CLAUDE.md`

`sshPart` reads `segments[2]` as the route name, so `ssh/api/handlers/hub.ts` would lose the rule that keeps hub and node apart.

- [ ] Write the failing tests: `server/src/ssh/api/handlers/hub.ts` fails on an import of `../../node/SshBroker`. `server/src/ssh/api/handlers/node.ts` fails on an import of `../../hub/GrantStore`.
- [ ] Make `sshPart` use the file name of any file below `ssh/api/`.
- [ ] Change the `api/` paragraph of `server/CLAUDE.md`: router files connect paths to handlers, and `api/handlers/` holds the handlers.
- [ ] Verify all, then commit `chore(lint): keep the ssh layout rules for handler modules`.

### Task 5b: Move the handlers that are in `app.ts` and other non-route files

- [ ] List every route registration: `rtk bypass grep -rnE "\.(get|post|put|patch|delete|all)\(\s*[\"'`/]" server/src`. Assign each file to Task 5b, 6, 7 or 8.
- [ ] Move the inline handlers of `app.ts` (such as `/healthz`, `/sessions/watch` and the two `notFound` handlers) and of any file not covered by Tasks 6 to 8 into handler modules of their feature. A handler with no feature goes to a lowercase file next to `serve.ts`.
- [ ] Verify all, then commit `refactor(server): move the handlers out of app.ts`.

### Task 6: Instance and session routes

**Files:** `instances/api/instances.ts`, `sessions/api/session.ts`, `sessions/api/permissions.ts`, their wiring files and tests

**Interfaces:**
```ts
instancesApi({ cfg, instances, sshUsable, starter: InstanceStarter, list: InstanceList })
sessionApi({ instances, catalog: SessionCatalog, background: SessionBackground, run: Runner })
permissionsApi({ instances, sessions: SessionCatalog, editor: RuleEditor, isRoot? })
```

- [ ] Write the failing test: `instancesApi` with a replaced `list` answers `GET /instances` from it, through `router.request` with no parent app.
- [ ] Write a test on `testNodeApp`: one request to each of the instance, session and permission routes answers as before.
- [ ] Apply the route rules. One `BackgroundSessions` per process, shared with the feeds.
- [ ] Apply them also to `clone.ts`, `folders.ts`, `updates/api/node.ts` and `sessions/api/all.ts`. The wiring creates the `StoreStream` of `sessions/api/stream.ts` and `instances/api/events.ts`.
- [ ] Verify all, then commit `refactor(server): inject the instance and session routes`.

### Task 7: Host and auth routes

**Files:** `hosts/api/forward.ts`, `hosts/api/admin.ts`, `auth/api/oidc.ts`, `dependency-injection/hosts.ts`, `auth.ts`, tests

**Interfaces:**
```ts
hostsApi({ local, registry, listing: HostListing, audit: HostAuditLog, kit: ForwardKit, relay: DownloadRelay, recorder?: UpdateRecorder })
hostAdminApi({ registry, enrollment: HostEnrollment })
oidcUserAuth({ cfg, oidc, flow: OidcLoginFlow })
```

- [ ] Read `HostAuditLog`, `HostListing`, `UpdateRecorder` and `DownloadRelay` for mutable state. If one has state that differs between mounts, stop and report it.
- [ ] Write a guard test, which passes before and after, on `testHubApp` with `cli`: an update posted through `/cli/api/hosts/local/update` shows once in the record that the browser API reads.
- [ ] Apply the route rules. Build `forwarding` one time and mount the same router twice, if Hono allows it; if not, build two routers over the same objects.
- [ ] Apply the route rules also to `push/api/subscriptions.ts`, `updates/api/hub.ts`, `updates/api/events.ts`, `hosts/api/enrollment.ts` and `auth/api/cli.ts`.
- [ ] Verify all, then commit `refactor(server): inject the host and auth routes`.

### Task 8: SSH routes

**Files:** `ssh/api/node.ts`, `ssh/api/hub.ts`, `dependency-injection/ssh.ts`, `node.ts`, tests

**Interfaces:**
```ts
sshNodeApi({ grants: NodeGrantManager, broker, keyscan })
sshManagedApi({ installer: ManagedKeyInstaller })
sshApi({ service, keys, targets, grants, domain: SshTargetService, unlock: UnlockParser, hostIds, user, audit })
```

- [ ] Write the failing test: `sshManagedApi` with a replaced installer answers `GET /hostkey` from it. Type the dependency as `Pick<ManagedKeyInstaller, "hostKey" | "authorize" | "deauthorize">`.
- [ ] Apply the route rules. `PendingSigns` and `TargetLocks` are created in the wiring. `ssh/node` and `ssh/hub` code stays apart.
- [ ] Apply the route rules also to `sudo/api/` and `ssh/api/local.ts`.
- [ ] Test the real in-process paths with no parent app: `HostListing` reaching `local.request("/node")`, the client of `createLocalSsh`, and `localHostClient(sudoLocalRouter(...))`.
- [ ] Test on the hub: an instance with SSH requests on, started through the API, has its control socket before the 201.
- [ ] Verify all, then commit `refactor(server): inject the SSH routes`.

## Rules for the helper tasks (9 and 10)

For each helper: make it a required constructor value typed as `Pick<Helper, ...>`, create it in the wiring file, add it to that file's `Partial` replacements, and write one test that passes a fake through the replacement. Direct constructor calls in tests move to a builder in `server/test/wiring.ts`.

### Task 9: Session and instance helpers

- [ ] `SessionCatalog` takes `chains` and `nameMemory`. The wiring calls `nameMemory.useFs(fs)` with the same `fs` as the catalog.
- [ ] `HubInstanceFeed` takes `{ store, index, viewers }`, `NodeInstanceFeed` takes `{ index, watch }`. The index subscription stays in the feed and is made before `start()`.
- [ ] `InstanceIndex` and `SessionIndex` take a required `source: ChangeSource`, with the poll intervals of today (`INSTANCE_ACTIVE_MS` twice and `INSTANCE_PASSIVE_MS` for instances, defaults for sessions).
- [ ] `CloneJobs` takes `cleanup`. `createCloner` receives `{ logins, jobs, lister }`, and `instanceCloner` keeps its refusal when `trustFolder` is missing.
- [ ] Verify all, then commit one change for each of the two features.

### Task 10: Watcher fleet and maintenance planner

**Interfaces:**
```ts
type WatcherFactory = (watch: { host: string; signal: AbortSignal }) => Pick<HostStreamWatcher, "run" | "endRestartWindow">;
// NodeWatcherFleet takes { registry, clock, board, createWatcher, ...what it still calls }
// SshService deps gain planner: Pick<MaintenancePlanner, <the methods it calls>>
```

- [ ] Write the failing test: a fleet with a fake `createWatcher` calls it one time for each host of the registry after `start()`, and not before.
- [ ] `clock`, `callbacks` and `board` are created in `dependency-injection/hosts.ts` in that order.
- [ ] `SshService` takes `planner`. The wiring keeps the `localReady` and `hasSsh` defaults of today.
- [ ] Verify all, then commit one change for each of the two.

### Task 11: Review the tests

- [ ] List the candidates of two kinds: (1) permutations on a parent that only cover its integration with a sub unit that is now injected, (2) tests that become identical to a sibling when the dependency is a mock.
- [ ] For each candidate, name the test that covers the behavior. If none does, move the case to the sub unit's test first.
- [ ] Keep at least one test of each parent with the real sub unit.
- [ ] Before the removals, run `bun test --coverage --coverage-reporter=lcov server ./cli` and copy the lcov file outside the repository. Remove, run it again, and compare. Explain each lost line.
- [ ] Verify all, then commit `test(server): remove tests that injection made unnecessary`. The commit body lists each removed test and the test that covers it.

### Task 12: Docs and follow-up

- [ ] Update `docs/development.md` if it describes the wiring. Update the Serena memory `core` ("composition root").
- [ ] Verify all. Run `bun run build`.
- [ ] Check with a search that no `as never` or `as unknown as` was added: `git diff main -- server | grep -E "^\+.*as (never|unknown as)"`. Expected: no output, apart from lines that only moved.
- [ ] Create the level 3 issue with `gh issue create --title "refactor(server): dependency injection level 3" --body-file <file>`. The body lists: private locks and queues, per-instance and per-grant factories, a root inside each platform folder, the node stop of its session index and feed, and a reference to #147.
- [ ] Report that the work closes #147. A pull request, when asked for, says `Closes #147` and needs the `windows` CI job to pass.
