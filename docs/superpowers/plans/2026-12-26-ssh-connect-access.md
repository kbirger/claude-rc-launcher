# SSH Access on the First Connection: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session runs `ssh <target>`, and the first login opens the approval on the owner's phone and waits. No `claude-rc` step and no extra flags.

**Architecture:** First the shared checks of a login (binding and login data), then the hub: it takes the new fields, checks each signature and sends more about each target. Then the node: one agent for each instance that asks the hub, and the included ssh config. Then the Linux wiring, the texts, the approval screens and a test with a real `ssh`. Windows comes last, after a hand test.

**Tech Stack:** Bun and TypeScript (Hono, `node:crypto`, `bun test`), SvelteKit (Vitest), Kotlin Multiplatform, OpenSSH 8.9 or later as the client.

**Spec:** `docs/superpowers/specs/2026-12-25-ssh-standing-agent-design.md` (approved 2026-12-26). Read it before any task. Decision numbers below refer to it.

## Global Constraints

- The private key never leaves the hub. The node agent holds public keys only.
- Today's flow (`claude-rc ssh request`, `ssh -F`), test grants and maintenance grants keep their behavior, their files and their wire form. Their tests stay green without a change of what they expect.
- No route is added. `/api/ssh/grants/:id/run` belongs to issue 229. Nothing looks at the host id `local`.
- An old hub or an old node keeps working with today's flow (Decision 5).
- No limit on the number of prompts (non-goal). Do not add one.
- A file that `ssh` reads is never replaced before `ssh -G` took the new text (Decision 1). A test never touches the real `~/.ssh`.
- `$CLAUDE_RC_SSH_AGENT` has no braces, and the `exec` text holds no quotes inside it.
- Repo rules: names of two characters or more, complexity 7 or less (5 in `api/`), no raised lint limit, English a non-native reader can follow. A platform difference sits in `platform/`.
- Verify (TypeScript): the tests of the task while you work, then `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check` once. In the cloud container, 4 tests of `server/test/ssh/provisioner.sh.test.ts` fail on `main` too, because it runs as root.
- Each task is one commit on `claude/project-thread-cgmbq3` (PR 239), with the session's attribution lines.

## Review Focus

- The hub signs nothing but a login to the pinned host for the account of the target, on every grant (Tasks 1 and 3).
- A connection that forwards the agent never gets a key or a signature (Tasks 1 and 6).
- No path leaves a bad `~/.ssh/config.claude-rc` in place, follows a link or changes more than one line of `~/.ssh/config` (Task 7).
- One login never makes two prompts, and a late approval signs nothing for a client that left (Task 6).

---

### Task 1: The checks of a login

**Files:**

- Create: `server/src/ssh/HostBinding.ts`, `server/src/ssh/LoginRequest.ts`, `server/test/ssh/HostBinding.test.ts`, `server/test/ssh/LoginRequest.test.ts`, `server/test/ssh/loginvectors.ts`
- Modify: `server/src/ssh/agentproto.ts`, `server/test/ssh/agentproto.test.ts`

**Interfaces:**

- `parseRequest` gives a new kind for type 27 with the name `session-bind@openssh.com`: `{ type: "session-bind"; hostKey; sessionId; signature: Uint8Array; forwarding: boolean }`. Another extension stays `other`.
- `successAnswer(): Uint8Array` (type 6).
- `interface HostBinding { hostKey: Uint8Array; sessionId: Uint8Array; signature: Uint8Array }`
- `bindingHolds(binding: HostBinding): boolean`: the signature of the host key over the session id. An unknown key type or broken bytes give `false`, never a throw.
- `loginProblem(input: { data: Uint8Array; keyBlob: Uint8Array; account: string; hostKey: string; binding?: HostBinding }): string | undefined`: the whole of Decision 4 in one call. `hostKey` is the pinned `<type> <base64>` line. `undefined` means that the login may be signed.

Both parts are pure and shared: the hub and the node agent call the same functions.

- [ ] **Step 1:** Make the vectors in `loginvectors.ts` in code: host keys from `generateKeyPairSync` (ed25519, P-256, P-384, P-521, RSA), a helper that builds `userauth` data for `publickey` and `publickey-hostbound-v00@openssh.com`, and one binding recorded from a real OpenSSH login.
- [ ] **Step 2:** Failing tests. Binding: each key type holds; a changed session id, signature or key does not; an RSA signature with SHA-1 (`ssh-rsa`) does not; an ECDSA number with a leading zero and one shorter than the curve hold. Login: both methods pass; another account, key, session id, service, method, pinned key or host-bound key is refused; a missing signature flag, cut data and extra bytes at the end are refused; without a binding only the session id check is left out.
- [ ] **Step 3:** Implement with `Cursor` and JWK keys, as Decision 4 says. Verify. Commit `feat(ssh): check the host binding and the login data`.

### Task 2: One frame loop and one Unix transport for the agents

**Files:**

- Create: `server/src/ssh/node/AgentServer.ts`, `server/src/ssh/node/UnixAgentTransport.ts`, tests for both
- Modify: `server/src/ssh/node/GrantAgent.ts`, `server/src/ssh/index.ts`

**Interfaces:**

- `AgentServer`: owns the frame reader and the order of the answers of each connection. `new AgentServer(transport: AgentTransport, open: () => AgentSession)`, `start(): Promise<string>`, `stop(): Promise<void>`.
- `interface AgentSession { answer(request: AgentRequest): Promise<Uint8Array>; closed(): void }`: one for each client connection.
- `UnixAgentTransport implements AgentTransport`: today's `listenStaged` code of `GrantAgent`. New: it calls `ConnectionHandler.close` when the client goes.

- [ ] **Step 1:** A failing test: the Unix transport reports the close of a client once.
- [ ] **Step 2:** Move the code. `GrantAgent` keeps its options and its behavior, and `GrantAgent.test.ts` stays as it is. Verify. Commit `refactor(ssh): share the agent loop and the Unix transport`.

### Task 3: The hub checks what it signs

**Files:**

- Modify: `server/src/hosts/NodeStreamState.ts`, `server/src/hosts/eventPayloads.ts`, `server/src/ssh/hub/GrantStore.ts`, `server/src/ssh/hub/SshService.ts`, `server/src/ssh/hub/notify.ts`, and their tests

**Interfaces:**

- Event `ssh.request`: `trigger?: "connect"`. Another value drops the event.
- Event `ssh.sign`: `binding?: { hostKey: string; sessionId: string; signature: string }`, each in base64. A `FieldKind` `binding?` checks the three texts and copies only them. Each one is at most `MAX_BLOB_CHARS`.
- `Grant.trigger?: "connect"`, set by `GrantStore.request`. The audit line of the request gets ` trigger=connect`. `projection` in `api/` passes it on.
- `POST /sign-result`: a refusal because the grant is not active, or is not known, has `code: "grant-ended"` next to `error`.

- [ ] **Step 1:** Failing tests: the fields survive `asHostEvent`, and a bad `trigger` or `binding` drops the event; `signResult` refuses a login problem on an explicit grant, on a test grant and on a connect grant; it refuses a sign without a binding on a connect grant only; the refusal of an ended grant has the code, and a refused login has not; a refused sign writes one audit line without the data; the push of a connect request is `<instance> is connecting to <target>` with no address.
- [ ] **Step 2:** Implement. `signResult` reads the target of the grant, calls `loginProblem` and only then `grants.sign`. A maintenance grant must not lose a run for a refused login. The tests that sign free text now sign a built login (`loginvectors.ts`). Verify. Commit `feat(ssh): sign only logins, and take requests from a connection`.

### Task 4: The hub tells the nodes about the targets

**Files:**

- Modify: `server/src/ssh/hub/SshService.ts`, `server/src/ssh/hub/SshTargetService.ts`, `server/src/ssh/api/handlers/hub.ts`, and their tests

**Interfaces:**

- `PUT /targets` body: `{ connectRequests: true, targets: [{ id, account, address, port, publicKey, hostKey }] }`. `publicKey` is the base64 blob of `keys.publicLine`. A target with no key or no pinned host key goes out as today, with `id`, `account` and `address` only, so that it stays in `claude-rc ssh targets`.
- `POST /grants` gets `trigger: "connect"` for such a grant.
- `SshTargetService.pinHostKey(id, line)` and `pinManaged(id)`: store the key, and when it changed, end the pending and active grants of the target (`endGrantsOf`, which spares a maintenance grant) and push the targets to its nodes. The handlers `pinHostKey` and `pinManagedKey` call these.
- `onNodeOnline` also ends the pending connect grants of the node (`node-lost`). Pending explicit grants stay.

- [ ] **Step 1:** Failing tests: the body of the push; a target without a key; a new host key ends the grants and pushes, and the same key does neither; a node that comes online ends pending connect grants only.
- [ ] **Step 2:** Implement. Verify. Commit `feat(ssh): send keys and ports of targets, and act on a new host key`.

### Task 5: The node records who may use a grant

**Files:**

- Create: `server/src/ssh/node/GrantTable.ts` and its test
- Modify: `server/src/ssh/node/NodeGrantManager.ts`, `SshBroker.ts`, `PendingSigns.ts`, `types.ts`, `server/src/ssh/api/handlers/node.ts`, `server/src/dependency-injection/sshnode.ts`, the wirings that make `SshNodeOptions`, and their tests

**Interfaces:**

- `GrantTable`: `add({ grantId, instanceId, targetId })`, `remove(grantId)`, `find(instanceId, targetId): string | undefined`, `clear()`. `NodeGrantManager` fills it for both kinds of grants, after a grant opened, and empties it on `close` and `reset`.
- `TargetSummary` gets the optional `connect?: { port: number; publicBlob: Uint8Array; hostKey: string }`. It is set only when the body has `connectRequests: true` and the entry holds all three fields. `SshBroker.onTargets(listener)` tells the config writer of Task 7.
- `SshBroker.connect({ instanceId, targetId }): Promise<void>`: publishes `ssh.request` with the trigger, or waits with the request that already waits for this pair. It ends after 10 minutes, as `request` does. `activateConnect(requestId): boolean`. `reject` and `isWaiting` know both kinds. `failConnects(reason)` runs at a reset.
- `PendingSigns.forwarder(grantId, binding?)`. A refusal with the code `grant-ended`, and `fail(grantId)`, reject with `GrantEndedError`.
- `NodeGrantManager.open` for `trigger: "connect"`: no folder, no agent, no files. It adds the grant and activates the request. The answer is `{}`. The hub takes that answer for a connect grant.
- `GrantTable` and `PendingSigns` are made in the wiring of the platform and go through `SshNodeOptions`, because the agents of the instances need the same objects.

- [ ] **Step 1:** Failing tests: two `connect` calls for one pair publish one event and both end with the approval; another instance gets its own; `open` with the trigger makes no file; `open` for a request that no longer waits gives 409 and no entry; a reset fails waiting connects and not waiting explicit requests; a body from an old hub gives targets without `connect`.
- [ ] **Step 2:** Implement. Verify. Commit `feat(ssh): requests from a connection on the node`.

### Task 6: The agent of an instance

**Files:**

- Create: `server/src/ssh/node/InstanceAgent.ts`, `server/test/ssh/node/InstanceAgent.test.ts`
- Modify: `server/src/ssh/index.ts`

**Interfaces:**

- `new InstanceAgent({ instanceId, transport, targets: () => TargetSummary[], grants: Pick<GrantTable, "find" | "remove">, connect, sign })` with `start()` and `stop()`. `connect` is `SshBroker.connect`, and `sign` is `PendingSigns.forwarder`.

**Rules** (Decisions 2 and 3):

- The state of a connection is `unbound`, `bound` or `refused`. A bind for forwarding, a binding that does not hold and a second bind lead to `refused` for the rest of the connection.
- List: the targets whose pinned key is the key of the binding, with the comment `claude-rc:<target id>`.
- Sign: find the target by key blob in that list, run `loginProblem` with the binding, then use the active grant or ask with `connect`. A `GrantEndedError` removes the grant and tries once more. A second one is a failure.
- After each wait, look whether the client is still there. If it is not, sign nothing.

- [ ] **Step 1:** Failing tests, one for each rule and each row of the table in Decision 2. Also: two connections of one instance share one request; `ssh root@router` fails and publishes nothing; a grant of `claude-rc ssh request` is used; an instance never uses the grant of another instance; a deny and an expiry fail the login.
- [ ] **Step 2:** Implement on `AgentServer`. Verify. Commit `feat(ssh): one agent for each instance`.

### Task 7: The included ssh config

**Files:**

- Create: `server/src/ssh/node/clientconfig.ts` (pure text), `server/src/ssh/node/ClientConfigFiles.ts` (the files), tests for both
- Modify: `server/src/ssh/node/commands.ts` (`checkConfig`: runs `ssh -F <file> -G <destination>` with a given value of the variable), `server/src/config/InstanceParser.ts`, `server/src/config/parse.ts` (`installSshConfig`, default `true`), the config test

**Interfaces:**

- `clientConfig({ targets, folder, owner, sessionTest }): { text: string; skipped: string[] }`: a first line with `managed by claude-rc-launcher` and the state folder of the node, then the blocks of Decision 1. `sessionTest` is the `exec` text of the platform. `skipped` names the address blocks that were left out and why.
- `knownHosts(targets): string`, with `knownHostsLine`.
- `new ClientConfigFiles({ sshFolder, owner, check, log })` with `apply(targets)` and `remove()`. One call runs at a time, and the last list wins. It never throws: a failure is one line in the log. The home is `userInfo().homedir`, because `ssh` reads the passwd entry and not `HOME`.

**Order of `apply`:** no target with `connect` means `remove()`. Else check the folder and the first line of an existing file (another node: stop). Write the key files and `known_hosts` under new names and rename them. Write the config under a temporary name, run every check of Decision 1 on it, then rename it. Add the `Include` line last. Delete key files of targets that are gone. A text that did not change skips the checks and the write, but the `Include` line is looked at each time.

- [ ] **Step 1:** Failing tests in a temporary folder with the real `ssh -G`: the text of a target with an ed25519 and with an RSA host key and with another port; the two reasons for no address block; an account with `*`; a home with a space, a quote or `$` gives no files and one log line; a failed check keeps the old file, also when only the address block is wrong; the block applies with the variable and not without it; the `Include` line comes first, once, and the rest of the file stays byte for byte, also with no line break at the end; `~/.ssh/config` as a link, `~/.ssh` as a link and a file of another owner or with write rights for others are left alone; the file of another node is left alone; `remove` deletes only our files.
- [ ] **Step 2:** Implement with `writeNewFile` and `rename`. Verify. Commit `feat(ssh): write the ssh config of the targets`.

### Task 8: The Linux node

**Files:**

- Modify: `server/src/platform/linux/unit.ts`, `LinuxInstances.ts`, `LinuxSshControls.ts`, `LinuxNodeSsh.ts`, `wiring.ts`, `server/src/instances/types.ts`, `server/src/instances/daemonrefresh.ts`, and their tests

**Interfaces:**

- `renderUnit` writes `CLAUDE_RC_SSH_AGENT=<sshDir>/<id>/agent.sock` after the control lines, when SSH requests are on and `UnitOptions.sameAccount` is true. `LinuxInstances` sets it: user scope, or the account of the instance is the account of the node.
- `Instances.refreshInstanceUnits?(log)`: for each managed unit with SSH requests on whose agent line is missing or differs, render the unit as `changeSettings` does and replace the file. Then one `daemon-reload`, and no restart. It takes the change lock of the instance, and skips one that is busy. It runs after `refreshDaemonUnits`.
- `LinuxSshControls` starts and stops the `InstanceAgent` with the control socket of an instance that has SSH requests on and runs as the account of the node. A failed agent is one log line, and the control socket still opens.
- `LinuxNodeSsh` makes the `GrantTable`, the `PendingSigns` and the `ClientConfigFiles`, and calls `apply` on each new target list. With `install_ssh_config = false` it calls `remove` at the start and never `apply`.

- [ ] **Step 1:** Failing tests: the unit line for each case of scope, account and setting; `parseUnitSettings` of a unit with the line gives the same settings; the refresh changes only units that need it, keeps a paused instance paused and calls no `restart`; the agent follows the switch of the instance; the socket has mode 600 and the owner; the config follows the targets and the opt-out.
- [ ] **Step 2:** Implement. Verify. Commit `feat(ssh): the agent and the ssh config on a Linux node`.

### Task 9: A test with a real `ssh` and `sshd`

**Files:**

- Modify: `server/test/ssh/e2e.test.ts`, `server/test/ssh/node/fakesshd.ts`

- [ ] **Step 1:** With the hub, the node and a real `sshd` of the existing test: `ssh -F <included file> <target> true` waits, the test approves, and the command ends with 0. A second login needs no approval. `<account>@<address>` works. After a revoke the next login asks again. `scp` copies a file. A server with another host key gets no signature and makes no request. The `ssh -F` flow of an explicit grant still works.
- [ ] **Step 2:** Verify that the test does not touch the real `~/.ssh`. Commit `test(ssh): a login that waits for the approval`.

### Task 10: The approval screens

**Files:**

- Modify: `web/src/lib/features/ssh/api.ts`, `ApproveSheet.svelte`, `GrantList.svelte` and their tests; `app/shared/src/commonMain/kotlin/io/github/kbirger/clauderc/ssh/SshApi.kt`, `shell/AppShellActions.kt` and their tests

- [ ] **Step 1:** Failing tests: a grant with `trigger: "connect"` shows "Started by an SSH connection." in the sheet, in the list and in the native prompt; a grant without it is unchanged.
- [ ] **Step 2:** Implement. Run the Svelte autofixer, or `bun run --cwd web check` when `svelte.dev` is blocked. Run `./gradlew check assembleDebug` in `app/`. Commit `feat(ssh): show that a connection asked`.

### Task 11: The skill and the documentation

**Files:**

- Modify: `server/src/ssh/node/skill.ts` and its test, `docs/ssh-delegation.md`, `docs/configuration.md`, `docs/cli.md`, `docs/api.md`, `docs/security.md`, `docs/superpowers/specs/2026-11-23-ssh-delegation-design.md` (a pointer to the new spec)

- [ ] **Step 1:** The skill: `ssh <target>` first, run in the background because it waits; once more after a timeout; stop after a deny; `claude-rc ssh request` to give a reason, and when the variable `CLAUDE_RC_SSH_AGENT` is not set.
- [ ] **Step 2:** The guide: the flow, the files, `install_ssh_config`, the change for `<account>@<address>`, Ansible and `ControlPersist`, clients without the binding, one account as one trust zone, and the restart that a running instance needs. Say that the hub signs only logins now.
- [ ] **Step 3:** Verify. Commit `docs(ssh): access on the first connection`.

### Task 12: Windows

This task waits for a hand test on a real Windows node, which needs the owner's approval. Tasks 1 to 11 can merge without it. Until then a Windows node starts no such agent and writes no ssh config, and its sessions use today's flow.

**Files:**

- Modify: `server/src/platform/windows/WinSshNode.ts`, `pipe.ts`, `wiring.ts`, and their tests

- [ ] **Step 1 (hand test):** With a temporary config file and a stand-in agent on a pipe, find out with `ssh.exe`: which `exec` text is true only with the variable set; whether `IdentityAgent $CLAUDE_RC_SSH_AGENT` takes `//./pipe/<name>`; whether `session-bind` arrives; whether `ssh.exe` accepts the access list of the files. Write the results into the spec. If one fails, stop here and leave Windows on today's flow.
- [ ] **Step 2:** Failing tests, then the agent pipe and the variable for each start of an instance, the config files with access lists, and the `exec` text of the platform. Verify. Commit `feat(ssh): access on the first connection on Windows`.

## After the tasks

- [ ] Review of the whole change against the spec, with the Review Focus above.
- [ ] A test build, and a hand test on `kirhub` with a real target and the phone. Both need the owner's approval first.
- [ ] The title of the pull request becomes `feat(ssh): ssh access that asks on the first connection`.
