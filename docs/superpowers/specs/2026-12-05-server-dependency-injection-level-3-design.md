# Server dependency injection, level 3 (issue #162)

Status: approved by the owner. The other reuse candidates are in #177.

## Intent

The owner wants better testability and more code reuse. Level 2 moved the long-lived objects into `server/src/dependency-injection/`. The platform folders still create real parts on their own. A forgotten argument can then reach the real machine. Production code tests `NODE_ENV` to stop that. Some platform code also exists more than one time.

## Goals

- Production code in `server/src/` has no `NODE_ENV` test.
- A constructor or factory that touches the machine requires that part. A forgotten part fails the type check.
- A test that uses the shared test driver gets a fake SSH machine, never the real one.
- One copy each of the updater frame, the instance operation guard and the queue for each key.

## Non-goals

- Passing in `SudoPending`. It is a list in memory.
- Factories for grant agents and control sockets. `createAgent` already replaces the agent.
- A stop for the session index and the instance feed of a node.
- The repeats in `ssh/provisioner.ts`, in the two SSH stores and in the two machine classes. They get a separate issue.
- Other optional test inputs such as `sleep`, `chown` and `isRoot`, unless the part is listed below.
- A test review (Task 11 of level 2).

#162 lists items that this design leaves out. The pull request says so, and the owner decides if #162 closes.

## Anti-goals

- A test run can reach the real `sshd`, a real home folder, `/run/claude-rc-ssh` or a real provision script through a forgotten argument.
- Two owners share a lock or a queue that they did not share before.
- A caller gets a different error, status or message than today.
- A test is removed and nothing else covers its behavior.

## Constraints

- No change of behavior in production.
- The level 2 rules stay: at most 4 parameters and 60 lines, names of two characters or more, no new `as never` or `as unknown as`.
- A platform folder imports a feature only through its `index.ts`. The two platform folders never import each other. The Linux binary holds no Windows code.
- The Windows node keeps feature parity. Windows tests run only in the CI `windows` job, so that job must pass.
- `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check` pass after each step.

## Approaches

Reuse has one sensible way: small classes that the platform code creates or receives. Base classes do not fit, because the two instance classes work very differently apart from these parts.

For the test guards, we considered four ways.

| Way | Trade-off |
| --- | --- |
| A. Required parts, delete all guards, no other change | Clean, but a test built on `linuxDriver` reaches the real machine with no error |
| B. Keep the optional parts, merge the guards into one | Safe and small, but no gain for testability |
| C. Required parts, one guard at the lowest point | Safe, but test logic stays in production code |
| D. A class with required parts, a safe test driver and a lint rule | No test logic in production. Safety depends on the test driver and the lint rule |

The owner picked D. It came from the owner's proposal to make `ssh.ts` a class.

## Design

### 1. Linux SSH becomes a class

`createLinuxSsh` in `platform/linux/ssh.ts` becomes a class `LinuxNodeSsh`, in a file of that name. It has the same role as `WinSshNode`. Its constructor takes the node options and a required object of machine parts: the top folder for SSH files, the user directory, `isRoot`, the log function, the sshd drop-in (required, can be `undefined`), the skill deployer, the skill text and the script runner.

A new function in the Linux platform folder creates the real parts. `linuxDriver` passes them to the class. Values that `NodeSshOptions` can give today (`dir`, `deploySkill`, `users`, and the others) still win over the real part. `driver.ssh` keeps its type, `NodeSshFactory`.

### 2. Windows SSH

`WinSshNode` already is a class. Its machine parts become required in the same way: the client check, the SID, `icacls`, the pipe transports and the skill deployer. `windowsDriver` supplies the real ones. `winEnabled: false` keeps its path.

### 3. Real runners

- `LinuxSshdMachine` and `LinuxElevateMachine` require `run`.
- `sshdDropinMain` and `elevateMain` today create a real machine when a caller gives none. They require it too, and `index.ts` passes it. Without this, a test could reach the machine after the guard is gone.
- `defaultRunAs` requires the function that runs a script. `defaultSshdReads` keeps its optional drop-in and keeps its 501 and 500 answers, without the test branch.
- The platform wirings pass the real functions.

### 4. Tests

- `testDriver` always replaces `ssh` with the real SSH class on fake machine parts. A test can still override `ssh`. Without a given folder, it uses a temporary one.
- On Windows tests, the same fake parts approach applies.
- Tests that build the SSH class pass fake parts.
- A lint rule lets only `test/testdriver.ts` and the platform driver tests import `linuxDriver`, `windowsDriver` and the functions that create real parts or run real commands. The test of a real runner itself is exempt, by name.
- Tests that expect a guard message are removed. The pull request lists each one and what replaces it: the type check, the lint rule or another test.
- `testDriver` still takes its other parts (updater, client versions, identity) from `linuxDriver`, as today.

### 5. Shared updater frame

The common body of `createServiceUpdater` and `createWindowsUpdater` moves to a class in `updates/`: the release tag test, the "another update is running" lock, the install test, the failure report and the lock that stays for a restart. Each platform gives its run and its install test. The order of the refusals and the message texts stay. Both factory functions keep their signatures, so their tests do not change.

### 6. Instance operation guard

A class in `instances/` holds the "in progress" set and the `ChangeLock`, and gives the 409 answers. `LinuxInstances` and `WinInstances` each receive their own one through the constructor. Linux also stores the user of an operation, so the class holds an optional value for each id. Each platform keeps its own order of tests. For example, Windows answers 404 before it marks an id.

### 7. Queue for each key

One class in `shared/` replaces the queue code in `AccountQueue`, `shared/safefile.ts`, both `trust.ts` files and, if its behavior is the same, the daemon unit queue in `LinuxInstances`. Each owner keeps its own queue. `ManagedKeyInstaller` requires its queue.

### 8. GitHub login manager

`createLoginManager` in `instances/ghlogin.ts` becomes a class. It requires `spawn` and the clock, so a test that forgets them cannot start a real `gh` process. The wiring supplies the real ones. The lint rule of section 4 also covers the real spawner.

## Order of work

1. The queue class.
2. The updater frame.
3. The instance guard.
4. The login manager.
5. The safe test driver, while the guards still exist.
6. Required parts for the runners, Linux SSH and Windows SSH. Remove each guard in the step that removes its fallback.
7. The lint rule.
8. Update `server/CLAUDE.md` and the Serena memory `core`.

## Left to the builder

- Names of classes, files and functions.
- How `trust.ts` and other repeated test fakes use shared helpers.
- The form of the lint rule.
