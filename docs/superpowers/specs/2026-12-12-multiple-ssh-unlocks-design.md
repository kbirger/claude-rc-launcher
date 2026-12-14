# More than one SSH unlock

Date: 2026-12-12. Status: design. Decision 1 approved by the owner on 2026-12-13. Nothing is built.

This is phase 2 of [the native app idea](../ideas/2026-12-12-native-mobile-app.md#suggested-order). It needs no app.

## Intent

The hub has one unlock for all SSH keys: one method (`prf` or `passphrase`) and, for a passkey, one credential. A second phone, a hardware key next to a phone, or a passkey with a passphrase as a fallback is not possible. The only way to change the unlock is a recovery, which ends every grant and needs one re-lock for each target.

The goal is a list of unlocks, called slots, where any slot opens the keys. Adding or removing a slot must not touch each target. A later phone key (phase 4) must fit as one more slot type, with no new key model.

## How it works today

From `server/src/ssh/hub/SshKeyStore.ts` and `server/src/ssh/hub/wrap.ts`:

- `keys.json` (version 1) holds `method`, `credentialId`, `recoveryPublicKey`, one salt for each store key, and one record for each key. A store key is a target id or `provisioner:<id>`.
- A record holds the public key, `wrapped` (AES-256-GCM under a wrap key from HKDF of the PRF output, or scrypt of the passphrase, with the salt of that key) and `recovery` (sealed to the X25519 recovery public key). The store key is the `aad` of both.
- `create` and `open` take one `UnlockSecret`. The client asks `GET /targets/:id/salt` for the salt of one key, and the passkey gives one PRF output for it. So one tap opens one key (`docs/security.md`, "One passkey tap or one passphrase opens one key only").
- A recovery sets a new method and puts every key on `pending`. `POST /targets/:id/rewrap` seals each key again, with the recovery code and the new unlock.
- An old binary reads any other `version` as an empty store, and writes that empty store at its next change. The comment on `VERSION` warns about this.

## Decisions

1. **A vault key (approved 2026-12-13).** The hub makes one X25519 vault key pair. Each target key is sealed to the vault public key, in the same way that `sealToRecovery` seals to the recovery key today. Each slot holds its own sealed copy of the vault private key. The recovery code holds one more copy.

   What this costs: one unlock now opens the vault, and the vault opens every key. A hub that is compromised while it holds the open vault can open every target key, not only the one of the grant. The hub keeps the open vault private key only for the few lines that open one target key, and zeroes it then. Today the rule "one tap opens one key" holds against a hub that only reads memory. It does not hold against a hub that serves changed code, because that code can ask the passkey for a second salt (the PRF `second` input) in the same tap.

   The other choice kept the rule: each slot seals each target key with its own salt. Then a new passkey needs about one tap for each two targets on both the old and the new passkey, and a new target waits until each passkey has tapped for it. The owner chose the vault key.

2. **Slot types.** `prf` (a passkey with a credential id) and `passphrase`. At most one `passphrase` slot, so a passphrase unlock needs no slot id and the CLI flow stays the same. At most 10 slots. Each slot has an id, a name that the owner types (for example "Pixel" or "YubiKey"), the time it was added, and the time it was last used.

3. **One salt for each slot.** The salt belongs to the slot, not to the target. The wrap key is HKDF of the PRF output (or scrypt of the passphrase) with the slot salt, and the `aad` is `vault:<slot id>`.

4. **One passkey prompt for all passkey slots.** The web client asks with every passkey credential in `allowCredentials` and the salt of each one in the PRF `evalByCredential` input. The person picks any of their passkeys. The client sends `{method: "prf", credentialId, secret}`, and the hub finds the slot by the credential id. If a browser returns no PRF result for `evalByCredential` (support was not checked in each browser), the client shows the passkey names and asks with one credential and `eval`.

5. **Target keys need no unlock to be made.** `create` seals the new key to the vault public key. `POST /targets/:id/key` loses its `unlock` field. An old client that still sends it is not refused.

6. **The recovery code opens the vault.** The record of a key has no `recovery` field any more. The vault private key is sealed once to the recovery public key. A recovery with the code opens the vault and adds a new slot in one step. No target needs a re-lock, and `POST /targets/:id/rewrap` and `pending` go away. A recovery still ends every active grant and removes every other slot.

7. **Add a slot.** Any slot unlocks, and the hub seals the open vault private key for the new slot. The new slot must open the vault before the hub saves it. For a passkey, the hub first gives out the id and the salt of the new slot. The client registers the passkey and asks it for the PRF of that salt. If the registration answer has no PRF result, the client asks once more with `get`.

8. **Remove a slot.** It needs an unlock from another slot, so that a stolen login cannot remove the slots. The last slot cannot be removed.

9. **Rotate the vault.** After a lost device, the owner can make a new vault key. The hub opens every target key with the old vault, seals each to the new vault, and seals the new vault private key for the slot that unlocked and for the recovery key. Every other slot is removed, because the hub cannot seal for a slot without its secret. The page says so before the owner confirms.

10. **A new file.** The version 2 store is `<state_dir>/ssh/vault.json`. After the migration, the hub renames `keys.json` to `keys.v1.json` and never writes it again. An old binary then finds no `keys.json` and shows the SSH setup. It never overwrites the keys. To go back to an old release, the owner renames `keys.v1.json` to `keys.json`. Targets made after the migration are lost on such a downgrade. The release notes say this.

11. **The migration.** A hub with `keys.json` and no `vault.json` keeps working as today and shows a banner: `Upgrade the unlock to allow more than one`. The upgrade needs every key open once:
    - With a passphrase: the owner types it once. The hub opens each key with its own salt. scrypt takes about 0.1 seconds for each key.
    - With a passkey: the owner types the recovery code, which opens every key at once. The page also offers to tap the passkey for each two keys instead, for an owner who lost the code.
    - The first slot is the current method. A passkey keeps its credential and gets a new slot salt, so it needs one more tap.
    - The hub writes `vault.json` first, then renames `keys.json`. If the hub stops between the two, it finds both at the next start, uses `vault.json`, and does the rename then.

12. **Audit.** One line for each slot add, slot remove, vault rotation, migration and recovery, with the slot id and name. A line never holds a salt, a secret or a sealed value.

## The data

```jsonc
// <state_dir>/ssh/vault.json, mode 600
{
  "version": 2,
  "vault": {
    "publicKey": "<x25519, base64url>",
    "recovery": "<vault private key sealed to the recovery key>",
  },
  "recoveryPublicKey": "<x25519, base64url>",
  "slots": [
    {
      "id": "s1",
      "type": "prf", // or "passphrase"
      "name": "Pixel",
      "credentialId": "<base64url>", // prf only
      "salt": "<16 bytes, base64url>",
      "wrapped": { "iv": "…", "ct": "…" }, // vault private key, aad "vault:s1"
      "addedAt": "2026-12-12T23:00:00Z",
      "lastUsedAt": "2026-12-12T23:05:00Z",
    },
  ],
  "keys": {
    "<target id>": { "publicKey": "…", "sealed": "<seed sealed to the vault public key, aad = store key>" },
    "provisioner:<target id>": { "publicKey": "…", "sealed": "…" },
  },
}
```

`wrap.ts` gets a general `sealToX25519(publicKey, plain, aad, info)` and `openWithX25519(privateKey, sealed, aad, info)`. `sealToRecovery` and `openWithRecovery` become calls of these with their own HKDF info, so the recovery format of existing files still opens. The vault seals use the info `claude-rc ssh vault`.

## Routes

The routes stay under `/api/ssh` and `/cli/api/ssh`. Every route here has the role `admin`, except `GET /status`.

- `GET /status` adds `slots`, a list of `{id, type, name, credentialId?, addedAt, lastUsedAt?}`, and `vaultVersion`, which is `1` before the migration and `2` after it. It keeps `method` and `credentialId` for an old client. They name the first slot.
- `GET /unlock` answers `{slots: [{id, type, credentialId?, salt}]}`. The client needs it to make an unlock. It replaces `GET /targets/:id/salt`, which answers the same data for one old client release, then goes away.
- An unlock in a body becomes `{method, secret, credentialId?}`. A `prf` unlock needs `credentialId`. A `passphrase` unlock must not have one.
- `POST /unlock/slots/begin` has the body `{type, name}`. The answer is `{id, salt}`. The hub keeps the pending slot in memory for 5 minutes.
- `POST /unlock/slots` has the body `{id, unlock, secret, credentialId?}`. `unlock` is an existing slot. `secret` is the new slot's secret. The answer is 200 with the slot list.
- `DELETE /unlock/slots/:id` has the body `{unlock}`. The unlock must come from another slot. The last slot gets 409.
- `POST /unlock/rotate` has the body `{unlock}`. It ends every active grant.
- `POST /unlock/migrate` has the body `{code}` or `{unlock}` for the passphrase, or `{unlocks: [...]}` for passkey taps that cover every key.
- `POST /recovery/begin` keeps its body `{code, method, credentialId?}` and adds `secret` and `name`. The answer has no `targets` list any more, because nothing waits for a re-lock.
- `POST /setup` adds `secret` and `name`, because the first slot is made at once.

The handlers follow the rule of `CLAUDE.md`: parse, call one `SshTargetService` (or a new `SshUnlockService`) method, map the result. The slot logic lives in the key store and the service.

## Web UI

- The SSH access page gets an Unlock methods card in place of the single method line: one row for each slot with its name, type and last use, a Remove button, and Add passkey and Add passphrase buttons. Check my passkey moves into the row of each passkey slot.
- The approve sheet, the target wizard and the provisioner card use the new unlock helper of decision 4. A passphrase field shows only when a passphrase slot exists. With both types, the sheet shows the passkey button and a "Use the passphrase" link.
- The target wizard loses its key unlock step, because a key needs no unlock to be made.
- The recovery flow loses the re-lock list. It asks for the code, the new slot and its name, then shows `Recovery is complete.`
- The migration banner of decision 11.
- `prf.ts` gets `unlockWithAnyPasskey(slots)`, with `evalByCredential`. Its `registerPasskey` takes the salt of the new slot.

## CLI

- A passphrase unlock is unchanged, because there is only one passphrase slot.
- A passkey unlock is unchanged: the command prints a link and waits.
- `claude-rc ssh key` and the provisioner commands stop asking for an unlock to make a key.
- `claude-rc ssh slots` lists the slots. Adding and removing slots is in the web UI only, because a passkey needs the browser.

## Docs

- `docs/security.md`: replace "One passkey tap or one passphrase opens one key only" with the rule of decision 1, and describe the vault, the slots and the rotation.
- `docs/ssh-delegation.md`: the Unlock methods and Recover sections, and the key lock diagram.
- `docs/api.md`: the routes above.
- `docs/web-ui.md`: the Unlock methods card.
- Release notes: the migration, and the downgrade step of decision 10, with a `MANUAL-UPDATE` footer only if the owner wants the update button locked.

## Tests

- `wrap.test.ts`: `sealToX25519` and `openWithX25519` round trip, a wrong `aad`, a wrong key, and old recovery values that still open.
- `SshKeyStore.test.ts`: create with no unlock, open with each slot, a wrong slot secret, add a slot that does not open (not saved), remove the last slot (refused), rotate (other slots gone, every key opens with the new vault), recovery (one step, other slots gone), a damaged `vault.json`, both files present at start.
- Migration: with a passphrase, with the recovery code, with passkey taps that miss one key (refused, nothing changes), and a stop between the write and the rename.
- The vault private key is zeroed after each open (a spy on the buffer, as the current tests do for seeds).
- Routes: the role checks, 403 for a wrong unlock, 409 for the last slot, the old `GET /targets/:id/salt`.
- Web: `prf.test.ts` for `evalByCredential`, the Unlock methods card, the approve sheet with both slot types, the recovery flow without the re-lock list, the migration banner.

## Non-goals

- Phone keys in secure hardware (phase 4). The slot list is made so that a `device` type can be added.
- Slots for each admin with their own scope. Any slot opens every key, as any unlock does today.
- A new recovery code. The recovery key stays the one of the first setup.
- More than one passphrase.

## As built (2026-12-14)

The implementation differs from the text above in these points:

- A version 1 hub opens its keys for grants, but refuses a new key (409, `needs-migration`) until the owner moves it to the vault. It has no slot routes.
- A recovery on a version 1 hub is the migration with the code: it moves every key to the vault in one step, so no target waits for a re-lock.
- `POST /targets/:id/rewrap` answers 410.
- New slots, setup and recovery use `POST /unlock/slots/begin` first. `POST /setup` and `POST /recovery/begin` take `{id, secret, credentialId?}` (plus `code` for a recovery) instead of `{method, ...}`.
- `POST /unlock/migrate` takes a new slot and exactly one of `code`, `passphrase` or `secrets` (an object from each store key to its PRF output). `GET /unlock` adds `legacyKeys`, the salts of `keys.json`, so the page can tap the passkey once for each key.
- With a passkey, the migration banner offers both the recovery code and one tap for each key.
- The web UI has no rotate button. Rotation is `POST /unlock/rotate` only.
- On a version 2 hub, `GET /status` keeps `method` (the type of the first slot) and `credentialId` (the first passkey) for an old client. The CLI picks the passphrase when a passphrase slot exists, else a passkey on the web page.
