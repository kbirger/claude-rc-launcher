# More Than One SSH Unlock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single SSH unlock of the hub with a list of slots (passkeys and at most one passphrase) that each open one vault key, and the vault key opens every target key. A recovery needs no re-lock. Making a key needs no unlock.

**Architecture:** First the crypto helpers. Then a new store for `vault.json` next to the old `SshKeyStore`, and a migration between them. Then the services switch to the new store, then the routes, the web client, the web screens and the CLI. The old store stays only as the migration source.

**Tech Stack:** Bun, TypeScript, `node:crypto`, Hono, SvelteKit with shadcn-svelte, Vitest and `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-12-multiple-ssh-unlocks-design.md`

## Global Constraints

- The decisions of the spec are fixed. Decision 1 (the vault key) was approved on 2026-12-13.
- No secret, salt or sealed value goes into a log, an audit line or an error text.
- Every buffer that holds a seed, a vault private key, a wrap key or an unlock secret is zeroed in a `finally` block. The current tests that spy on these buffers keep passing, and the new code gets the same kind of test.
- `keys.json` is never written after the migration starts. The migration writes `vault.json` first and renames `keys.json` second.
- A route file only connects paths to handlers. A handler parses, calls one service method and maps the result. Complexity 7 at most, 5 in `api/` files.
- Names of two characters or more. No `eslint-disable` without a reason.
- "Verify" means `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check`. In the cloud container, the 4 known root failures in `server/test/ssh/provisioner.sh.test.ts` are not new.
- After a change to a `.svelte` or `.svelte.ts` file, run the Svelte autofixer (or svelte-check where svelte.dev is blocked).
- Each task is one commit. Commit messages end with the attribution lines of the session.
- Base branch: `main`.

## Review Focus

- The open vault private key lives only inside one call and is zeroed in every path, including a throw (Tasks 2 and 3).
- A slot that does not open the vault is never saved (Task 3).
- Remove needs an unlock from another slot, and the last slot cannot go (Task 3).
- Rotate removes every slot except the one that unlocked, and every key opens with the new vault (Task 3).
- The migration refuses to finish unless every key was opened, and a stop between the write and the rename recovers at the next start (Task 4).
- An old binary that meets a migrated hub sees no `keys.json` and cannot overwrite the keys (Task 4).
- No route lets one unlock do more than the spec says, and every new route has the `admin` role (Task 6).

---

### Task 1: General X25519 seals in `wrap.ts`

**Files:**

- Modify: `server/src/ssh/hub/wrap.ts`, `server/test/ssh/hub/wrap.test.ts`

**Interfaces:**

- Produces: `sealToX25519(publicKey: string, plain: Uint8Array, aad: string, info: string): string`, `openWithX25519(privateKey: KeyObject, sealed: string, aad: string, info: string): Uint8Array`, `newX25519Pair(): { publicKey: string; privateKey: Uint8Array }` and `x25519PrivateKey(raw: Uint8Array): KeyObject`.
- `sealToRecovery` and `openWithRecovery` keep their signatures and call the new functions with the info `claude-rc ssh wrap recovery`.

- [ ] **Step 1:** Write failing tests: a round trip, a wrong `aad`, a wrong key, a damaged value, a value with another info that does not open, and a fixed recovery value made by today's code that still opens.
- [ ] **Step 2:** Run `bun test server/test/ssh/hub/wrap.test.ts`. Expected: FAIL (undefined).
- [ ] **Step 3:** Implement. Move the body of `sealToRecovery` and `openWithRecovery` into the general functions.
- [ ] **Step 4:** Verify. Commit `refactor(ssh): general X25519 seals in wrap`.

### Task 2: The vault store

**Files:**

- Create: `server/src/ssh/hub/SshVaultStore.ts`, `server/test/ssh/hub/SshVaultStore.test.ts`

**Interfaces:**

- Produces: `class SshVaultStore` over `CommittedState` with version 2 and the file `<state_dir>/ssh/vault.json`.
- Types: `UnlockSlot { id; type: "prf" | "passphrase"; name; credentialId?; salt; wrapped: Sealed; addedAt; lastUsedAt? }`, `SlotUnlock { method; secret: Uint8Array; credentialId? }`, `VaultKeyRecord { publicKey; sealed }`.
- Methods: `isSetUp()`, `slots()` (without `wrapped`), `unlockInfo()` (id, type, credential id and salt of each slot), `setup({ slot, secret, recoveryPublicKey })`, `create(targetId, slot)` (no unlock), `open(targetId, unlock, slot)`, `publicLine`, `removeSlot`, `remove`.
- `KeyError` gains `no-slot` and `last-slot`. `UnlockedKey` stays as it is.

- [ ] **Step 1:** Write failing tests: setup makes a vault and one slot; create needs no unlock and refuses a second key; open with the right slot; a wrong secret gives `wrong-unlock`; an unknown credential id gives `no-slot`; a passphrase unlock finds the one passphrase slot; `lastUsedAt` is set after a good open; a damaged or wrong-version file is an empty store; the `aad` binds a key to its store key; at most 400 keys.
- [ ] **Step 2:** Add a test that spies on the vault private key buffer and the wrap key, and checks that both are zero after `open`, also when the target key does not open.
- [ ] **Step 3:** Run the tests. Expected: FAIL.
- [ ] **Step 4:** Implement. `open` derives the wrap key of the slot, opens the vault private key, opens the target key, then zeroes the vault private key and the wrap key in `finally`. Reuse `unlockedKey` and `privateKeyOf` from `SshKeyStore.ts` by moving them to a small shared module, `server/src/ssh/hub/unlockedKey.ts`.
- [ ] **Step 5:** Verify. Commit `feat(ssh): vault store with unlock slots`.

### Task 3: Slot operations

**Files:**

- Modify: `server/src/ssh/hub/SshVaultStore.ts`, its test

**Interfaces:**

- Produces: `beginSlot(type, name): { id; salt }` (kept in memory for 5 minutes, at most 10 slots), `addSlot({ id, unlock, secret, credentialId? })`, `removeSlot(id, unlock)`, `rotate(unlock)`, `recover({ code, slot, secret })`.

- [ ] **Step 1:** Write failing tests: add a slot that opens (saved); a new secret that does not open (not saved); a second passphrase slot (refused); an 11th slot (refused); a pending slot after 5 minutes (gone); remove with an unlock of the same slot (refused); remove the last slot (`last-slot`); rotate (other slots gone, every key opens with the new vault, the recovery code opens the new vault); recover (every other slot gone, the new slot opens, a wrong code gives `wrong-recovery-code`).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. `rotate` opens every key with the old vault, seals each to the new vault in a draft, and writes once. A failure writes nothing.
- [ ] **Step 4:** Verify. Commit `feat(ssh): add, remove and rotate unlock slots`.

### Task 4: The migration

**Files:**

- Create: `server/src/ssh/hub/migrateVault.ts`, `server/test/ssh/hub/migrateVault.test.ts`
- Modify: `server/src/ssh/hub/SshKeyStore.ts` (an `openAll` for the migration only, and a read of the recovery copies), `server/src/ssh/index.ts` (pick the store at start)

**Interfaces:**

- Produces: `migrateToVault({ from: SshKeyStore, to: SshVaultStore, files, proof, slot })` where `proof` is `{ code }`, `{ passphrase }` or `{ unlocks }` (PRF secrets by store key). It returns the new slot list.
- At start: only `keys.json` means version 1 (the old store, with a banner). `vault.json` present means version 2. Both present means a stopped migration: use `vault.json` and rename `keys.json` to `keys.v1.json`.

- [ ] **Step 1:** Write failing tests: migrate with the passphrase, with the recovery code, with taps that cover every key, and with taps that miss one key (refused, no file written); the first slot keeps the passkey credential with a new salt; a write failure leaves `keys.json` alone; both files at start; `keys.v1.json` is never read again.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Open every key into memory, build the vault draft, write `vault.json`, rename `keys.json`, zero every seed in `finally`.
- [ ] **Step 4:** Verify. Commit `feat(ssh): migrate keys.json to the vault`.

### Task 5: Services on the vault

**Files:**

- Create: `server/src/ssh/hub/SshUnlockService.ts`, its test
- Modify: `SshTargetService.ts`, `SshService.ts`, `MaintenancePlanner.ts`, their tests

**Interfaces:**

- `SshUnlockService`: `status()`, `unlockInfo()`, `beginSlot`, `addSlot`, `removeSlot`, `rotate` (ends every active grant), `migrate`, `setup`, `recover` (ends every active grant). Each write gives one audit line with the slot id and name.
- `SshTargetService.createKey` and the provisioner key take no unlock. `checkUnlock`, `hasOpenKey`, `salt`, `rewrap` and the `pending` paths go away.
- `SshService.approve`, the test grant and the maintenance grants take a `SlotUnlock`.

- [ ] **Step 1:** Change the service tests first: a key made with no unlock, an approve with each slot type, rotate and recover end the grants, the audit lines.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep the error mapping of `SshService` (`wrong-unlock` is 403). Map `no-slot` to 403 and `last-slot` to 409.
- [ ] **Step 4:** Verify. Commit `feat(ssh): services use unlock slots`.

### Task 6: Routes

**Files:**

- Modify: `server/src/ssh/api/hub.ts`, `server/src/ssh/api/handlers/hub.ts`, `server/src/ssh/api/UnlockParser.ts`, `server/test/ssh/api/hub.test.ts`
- Create: `server/src/ssh/api/handlers/unlock.ts` if `handlers/hub.ts` passes 400 lines

**Interfaces:**

- New: `GET /unlock`, `POST /unlock/slots/begin`, `POST /unlock/slots`, `DELETE /unlock/slots/:id`, `POST /unlock/rotate`, `POST /unlock/migrate`.
- Changed: `GET /status` (adds `slots`, `vaultVersion`), `POST /setup` and `POST /recovery/begin` (add `secret` and `name`), `POST /targets/:id/key` (ignores `unlock`). `UnlockParser` reads `credentialId`.
- `GET /targets/:id/salt` answers the first passkey slot for one release. `POST /targets/:id/rewrap` answers 410.

- [ ] **Step 1:** Write failing route tests: role checks for each route, a bad body is 400, a wrong unlock is 403, the last slot is 409, the old salt route, the old rewrap route, and `/cli/api/ssh` has the same routes.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. One service call per handler.
- [ ] **Step 4:** Verify. Commit `feat(ssh): routes for unlock slots`.

### Task 7: Web client for slots

**Files:**

- Modify: `web/src/lib/features/ssh/prf.ts`, `unlock.ts`, `api.ts`, `queries.ts`, `mutations.ts`, their tests

**Interfaces:**

- `unlockWithAnyPasskey(slots): Promise<{ credentialId; secret }>` with `allowCredentials` of every passkey slot and `evalByCredential`. If the answer has no PRF result, it throws `PRF_PICK_ONE`, and the caller asks the person to pick a slot and calls `unlockWithPasskey(credentialId, salt)`.
- `registerPasskey({ salt })` evaluates the salt of the new slot. If the answer has no result, `addPasskeySlot` asks once more with `get`.

- [ ] **Step 1:** Write failing tests in `prf.test.ts` with a fake `navigator.credentials`: the right `evalByCredential` map, the credential id of the answer, the fallback error, and the second prompt on registration.
- [ ] **Step 2:** Run `bun run --cwd web test prf`. Expected: FAIL.
- [ ] **Step 3:** Implement, and the queries and mutations for the new routes.
- [ ] **Step 4:** Verify. Commit `feat(web): passkey unlock for any slot`.

### Task 8: Web screens

**Files:**

- Create: `web/src/lib/features/ssh/UnlockMethods.svelte`, `UnlockMethodsHarness.svelte`, `UnlockMethods.test.ts`, `MigrationBanner.svelte` and its test
- Modify: `SshPage.svelte`, `SetupForm.svelte`, `ApproveSheet.svelte`, `TargetWizard.svelte`, `ProvisionerKey.svelte`, `RecoveryFlow.svelte`, `CheckPasskey.svelte`, the matching `.svelte.ts` state files and tests

- [ ] **Step 1:** Find the shadcn-svelte parts for the slot list (Card, Table or Item, Button, Dialog through the shared sheet, Input). Use the MCP or the docs, as `CLAUDE.md` says.
- [ ] **Step 2:** Write failing component tests: the slot rows; Add passkey and Add passphrase; Remove asks for an unlock of another slot and is off for the last slot; the approve sheet shows a passkey button and a "Use the passphrase" link when both exist; the wizard has no key unlock step; the recovery flow has no re-lock list; the banner shows on version 1 and offers the passphrase or the recovery code, and taps as a last way.
- [ ] **Step 3:** Run them. Expected: FAIL.
- [ ] **Step 4:** Implement. Run the autofixer on every changed Svelte file.
- [ ] **Step 5:** Verify. Commit `feat(web): unlock methods card and slot flows`.

### Task 9: CLI

**Files:**

- Modify: `cli/src/hubcmds.ts`, `cli/src/sshmaintenance.ts`, `cli/src/sshtargetargs.ts`, `cli/src/commands.ts`, their tests

- [ ] **Step 1:** Write failing tests: `claude-rc ssh slots` prints the table of the spec; the key commands send no unlock; an approval prompts for the passphrase only if a passphrase slot exists, and else prints the link.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Read the slots from `GET /status`.
- [ ] **Step 4:** Verify. Commit `feat(cli): ssh slots, and keys without an unlock`.

### Task 10: Docs and release notes

**Files:**

- Modify: `docs/security.md`, `docs/ssh-delegation.md`, `docs/api.md`, `docs/web-ui.md`, `docs/cli.md`

- [ ] **Step 1:** `security.md`: replace "One passkey tap or one passphrase opens one key only" with the vault rule and its cost, and add the slots, the rotation and the downgrade step.
- [ ] **Step 2:** `ssh-delegation.md`: the Unlock methods section, the recovery steps without re-locks, and the key lock diagram with the vault.
- [ ] **Step 3:** `api.md`, `web-ui.md` and `cli.md`: the routes, the card and the command.
- [ ] **Step 4:** Release notes, through the commit footers of `docs/development.md#commit-footers`: the migration banner, and the downgrade step (rename `keys.v1.json` to `keys.json`, and targets made after the migration are lost). Ask the owner whether the update needs a `MANUAL-UPDATE` footer.
- [ ] **Step 5:** Verify. Commit `docs(ssh): more than one unlock`.
