# Summary
Bun.JS backend application. Strongly prefer an object oriented style, with use of SOLID principles.

## Source layout

Group server code by feature, not by kind of file. A feature is one thing the product does, such as SSH access, sessions or updates. Each feature has one folder in `server/src/`. Do not put the routes, services or stores of different features in one folder.

Inside a feature folder:

- `api/` holds the router files and the handlers. A router file connects paths to handlers. `api/handlers/` holds the handlers. A handler parses a request, calls one method of a service and maps the result to a status. It holds no business logic.
- The service classes, the stores and the domain types sit in the feature folder. When a feature has more than one part of the system, use a subfolder named after the part, such as `hub/` and `node/`.
- Code that runs only on one operating system does not sit in the feature folder. The feature holds an interface for it, and a platform folder holds the code. Read "Platform drivers" below.
- `index.ts` lists what other features can import.

`dependency-injection/` is not a feature. It holds the wiring functions that create the long-lived objects and connect them, with one lowercase file for each feature, and one for the hub and the node. Its files are part of the composition root. Only the composition root imports them. A wiring function creates objects and starts nothing. `shared/Lifecycle.ts` starts and stops the parts in stated orders.

These files stay at the top of `server/src/`:

- The entry points `index.ts`, `index.win.ts`, `hubmain.ts` and `nodemain.ts`, and `app.ts`, which mounts the routers. Together they are the composition root.
- `roles.ts` and `serve.ts`. Many features use them, so they are in no feature.
- `fallbacks.ts`: the handlers that belong to no feature, which are the health check, the unknown path and the error answer.

When you add a file, look for its feature folder first. Create a new feature folder only for a new feature.

## Platform drivers

`platform/linux/` and `platform/windows/` are driver folders, not features. Each holds the code that runs only on one operating system. Each has an `index.ts`. The entry point of the platform picks the driver: `index.ts` for Linux and `index.win.ts` for Windows.

`platform/driver.ts` holds the `PlatformDriver` interface. It lists the parts of a node or a hub that differ by operating system. Examples are the instances, the updater and the SSH wiring. `linuxDriver()` in `platform/linux/index.ts` builds the Linux driver. `windowsDriver()` in `platform/windows/index.ts` builds the Windows driver. The entry point gives the driver to `startNode` or `startHub`. The composition root imports `platform/driver.ts` only as types.

To add a piece of code that differs by operating system:

1. Put an interface for the piece in the feature that uses it. Export the interface from the `index.ts` of the feature.
2. Put one file that implements the interface in `platform/linux/` and one in `platform/windows/`.
3. Add a field for the piece to `PlatformDriver`. Set the field in `linuxDriver()` and `windowsDriver()`. If one platform has no such piece, make the field optional. Then leave it out on that platform.
4. The feature gets the piece from the driver, through `startNode` or `startHub`. It never imports a platform folder.

These rules hold for the folders:

- (i) Only `index.ts` imports `platform/linux/`, and only `index.win.ts` imports `platform/windows/`. Each imports the folder only through its `index.ts`. Type imports count too. Tests are exempt. The Linux binaries then do not contain the Windows code. Any other folder under `platform/` is refused until it has a rule.
- (j) `platform/linux/` never imports `platform/windows/`, and `platform/windows/` never imports `platform/linux/`.
- (k) A platform folder imports a feature only through the `index.ts` of the feature. It can import `shared/` files and `platform/driver.ts`.

Code outside `platform/` reads the platform only through `shared/HostPlatform.ts` and `shared/PathRules.ts`. The lint checks this. It also lets the composition root read `process.platform`.

`server/test/platform-boundary.test.ts` walks the value imports from both entry points. It checks that `index.ts` reaches no Windows file. It checks that `index.win.ts` reaches no file under `platform/linux/`. When it fails, it prints the import chain. It also checks that neither walk reaches `platform/driver.ts`, so that file stays types-only. The lint cannot check that, because the lint rule does not tell a type import from a value import.

CI checks the compiled binaries too, with `scripts/ci/binary-markers.ts`. The Linux binary must hold the Linux markers and no Windows marker. The Windows binary must hold the Windows markers and no Linux marker.

## Dependency injection

The server passes each object its dependencies. It uses plain TypeScript: no container, no decorators and no service locator. New code follows this pattern. If a case does not fit, ask before you add another way.

### Who creates what

- The composition root creates the long-lived objects and connects them: the entry points, `app.ts` and `dependency-injection/`.
- Each platform folder has a `wiring.ts` that creates the parts of the machine, such as the SSH folder, the sshd drop-in, the skill deployer, the command runners and the factories of the sockets that listen (the agent of a grant and the control socket of an instance). `linuxMachine` and `windowsMachine` gather them into a `LinuxMachine` or a `WindowsMachine` (`machine.ts` of the folder). The entry point gives it to `linuxDriver` or `windowsDriver`, and the driver creates nothing that reaches the machine. The `claude-rc` client creates its own in `cli/src/wiring.ts`.
- The driver also gives the runners that the platform-neutral code needs: `run` for the session routes and the background sessions, and `maintenanceSsh` for the maintenance grants of the hub, on the machine that runs them.
- A class creates only what is its own private state, such as a map or an operation guard. It creates no service, store or client that another object could need.
- Pass a class only what it uses. Do not pass it the whole set of objects.

### Constructors

- A constructor takes its dependencies as arguments. Type each one by what the class calls: an interface, or `Pick<SomeClass, "method">`.
- A part that touches the machine is required. Such a part runs a command, starts a process, or writes outside a folder that the caller gave. It has no fallback and no test of `NODE_ENV`.
- Creating an object starts no timer, network connection or process. Start and stop work goes into a part of `shared/Lifecycle.ts`, with its place in the start order and the stop order.
- A function has at most 4 parameters. Group more into one object.

### Wiring functions

- Each feature has one file in `dependency-injection/`. Its function takes the few objects that it needs from other features and returns what it built.
- It accepts `replace: Partial<result>` and uses `replaced` from `replace.ts`, so that a test can give any part.
- A router file receives ready objects, puts them on the context and connects paths to handlers. It creates nothing.
- A factory of `PlatformDriver` that can run only once uses `shared/once.ts`.

### Shared pieces

Use these before you write a new one:

- `shared/KeyedQueue.ts`: runs the work of one key one after the other.
- `instances/OperationGuard.ts`: one operation at a time for each instance.
- `updates/SingleRunUpdater.ts`: one update at a time, for any platform.

Two owners do not share a lock or a queue unless they must guard the same thing.

### Tests

- A test builds a node or a hub with `server/test/wiring.ts`, and a driver with `testDriver`. That driver is `linuxDriver` on `testLinuxMachine` of `server/test/fakemachine.ts`: it runs no command, its updater refuses, it has no users and no processes, and its SSH wiring runs on the fake parts of `server/test/fakessh.ts`. A test gives a part of the machine as the third argument of `testDriver`.
- Replace a dependency through a constructor or `replace`. Do not spy on a prototype or cast a partial object with `as never` when you can type the dependency narrowly.
- The lint refuses a test that imports a builder of the parts of the machine or a command runner (`REAL_MACHINE` in `eslint.config.js`). It also refuses an `import()` call of a module that holds one (`REAL_MACHINE_MODULES`), because it cannot check the names of such a call. When you add such a builder or runner, add its name to the list, and its module to both lists if it is new.
- Name a builder of a machine part after what it reaches, such as `linuxMachine`, `linuxSshdDropin` or `windowsUpdateEnv`. Do not call it `real` or `default`: production code does not know that tests have fakes.

## Events

Each process has one message bus (`shared/MessageBus.ts`, on RxJS). A node has a bus of `NodeTopics` (`hosts/nodeTopics.ts`). The hub has a bus of `HubTopics` (`hosts/hubTopics.ts`). The design is in `docs/superpowers/specs/2026-12-06-rx-message-bus-design.md`.

- A class publishes and subscribes only through the bus of its process. Do not add a listener set or an `onChange` method to a class.
- A new event type is a new key in `NodeTopics` (through the `NodeEvent` union) or in `HubOwnTopics`. The type of the value is part of the key.
- A node topic is also an SSE event of the node stream (`GET /api/events`): its name is the event name and its value is the data. A new node topic therefore changes the wire format. The hub router (`hosts/StreamEventRouter.ts`) checks the data of a node before it publishes.
- A local topic is a name in `NODE_LOCAL_TOPICS` (`sessions.watch`, `instances.watch`). The node stream never sends it, so it does not change the wire format. A heartbeat route publishes it, and an index reads it to set its poll rate (`shared/pollTriggers.ts`). The hub has the same topics in `HubOwnTopics`, for its own indexes.
- A producer of node events takes a `NodeEventSink`. It publishes wire topics only. On a node it gets the node bus. On the hub it gets `hostScoped(bus, LOCAL_HOST)`, so that the hub's own events take the same path as the events of a node.
- A subscriber ends its subscription in `stop()` or through the function that its `listen(bus)` method returns.
- A subscriber that throws does not stop the others. `installRxErrorLog` in `startHub`, `startNode` and `server/test/preload.ts` sends the error to the log.
- In tests, `server/test/nodebus.ts` reads and writes a node bus as `NodeEvent` objects, and `server/test/hubbus.ts` gives a hub bus that counts the open subscriptions.

## File names

- A file holds one main class. Name the file after the class, in PascalCase: `SshTargetService.ts` holds `SshTargetService`. A small type, an error type or an options type for that class can stay in the same file.
- If a file needs two classes, make two files.
- A file with no class is named for what it holds, in lowercase: `addresses.ts`, `grammar.ts`. One function that serves one class stays in that class file.
- These generic names are allowed: `index.ts`, `types.ts`, `errors.ts` and `constants.ts`. A feature folder has at most one of each.
- Do not name a file `helpers`, `utils`, `common` or `misc`. Name it for what it does, and put it in the feature that uses it.

## Imports

- `api/` can import services. A service must never import `api/`. Only the `api/` folder of the same feature and the composition root import an `api/` file.
- A feature imports another feature only through its `index.ts`. The platform folders, `roles.ts` and `serve.ts` also import a feature only through its `index.ts`. The composition root and the tests are exempt. `cli/` is a separate package, and these rules do not apply to it.
- `shared/` never imports a feature. It imports nothing outside `shared/`, except types from the root folder `shared/contracts/` (the wire types of the browser streams, imported with `import type` as `#contracts/<file>`).
- Hub-only code never imports node-only code, and node-only code never imports hub-only code. In `ssh/`, this means `hub/` and `node/`.

If fewer than two features need the code, or the code knows about one of them, keep it out of `shared/`.

`eslint.config.js` checks the import rules and the main file name rules. The lint checks relative imports only, so a `#contracts` type import from `shared/` is allowed. The lint also stops import cycles with `import-x/no-cycle`. That rule ignores type-only imports. The config lists two exceptions, each with its reason.

## Tests

Tests live in `server/test/`, in the same folder layout as `server/src/`. A test file has the name of the file it tests, with `.test.ts` added.

## Existing code

The files in `server/src/` follow this layout. When you move or add a file, keep to it. Do not start a partial move on your own. A planned move updates all the files of one feature at once.
