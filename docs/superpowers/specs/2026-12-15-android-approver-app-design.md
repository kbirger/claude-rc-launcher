# Android approver app

Phase 4 of [the native app idea](../ideas/2026-12-12-native-mobile-app.md#suggested-order). Status: approved by the owner on
2026-12-15. Nothing is built.

This phase builds on phase 3 ([device-signed sudo](2026-12-14-device-signed-sudo-design.md), spec in PR 215, code on
`claude/project-thread-c64ds0`). Phase 3 is still being hardened, so every place where this spec depends on its formats
or routes is marked **(phase 3)** and listed again in [Dependencies on phase 3](#dependencies-on-phase-3).

## Intent

Phase 3 lets a node trust a sudo ticket that a device key signed, but only a software key in a file can sign one today.
This phase ships the phone that holds the real key. One Android app, set up once, gives the owner:

- **A sudo signer.** A P-256 key in the phone's secure hardware signs device tickets and device changes after a
  biometric check. Sudo then works without authentik, which is the "No OIDC, app" column of the phase 3 table.
- **An SSH vault slot.** The phone opens the SSH vault like a passkey does today, with no browser and no PRF support
  problem (Bitwarden, browser versions).
- **Notifications that do not depend on a service worker.** A native notification with Approve and Deny, that the app
  can remove quietly when the request ends.

What it does not change:

- The hub still signs nothing. It carries requests and tickets, as in phase 3.
- SSH trust stays as it is. The phone's secret opens the vault on the hub, and the hub holds the open target key during
  a grant, as with a passkey today. Only phase 5 (SSH certificates signed on the phone) takes the key off the hub. The
  app does not claim more.
- The web UI keeps every feature. The app is an extra.

## Goals and anti-goals

- One app setup makes the phone both a sudo signer and an SSH slot. The owner should not need to know that these are
  two lists.
- The app's code is fixed when the APK is built. The hub never serves code to the app.
- No new service that the project must run, if the push spike of decision 8 works.
- Small: the app is an approver, not a second dashboard. A Dashboard button opens the hub in the system browser.
- Anti-goal: a new source of trust. The app logs in with the identity layer that exists (the CLI's OIDC client, or
  trusted-network mode), and approves with owner keys that the nodes and the vault already understand.
- Anti-goal: Google Play in this phase. The APK ships on GitHub releases.

## Approaches

Two questions: how much of the UI the app holds, and what it is built with.

Scope:

- **Approver only (picked).** The app holds the requests list, the approve sheets, setup and settings. Everything else
  opens the hub in the system browser. These parts change rarely, so the app and the hub drift little.
- **The whole web UI.** Dropped: the UI changes almost daily, so every hub update would need an app update.
- **The hub's pages in a web view.** Dropped: the hub's code would sit next to the keys. The app must never do this.

Stack (owner decision, 2026-12-15):

- **Kotlin Multiplatform with Compose Multiplatform (picked).** The request decoder, the ticket builder, the API
  client and the screens are shared Kotlin. Only the keys, push and the login browser are per platform, and those are
  native in every option. Compose for iOS has been stable since Compose Multiplatform 1.8.0 (May 2025), so phase 6 adds
  Swift for the keys and push, and no new UI. There is no web view and no JavaScript bridge between the screens and
  the keys.
- **Capacitor (first draft of this spec).** Dropped: its gain was reuse of the Svelte UI, but the builder check moved
  the login, the token store, push, the notification Deny and both keys into Kotlin anyway. What was left to reuse was
  about five small screens, at the cost of a web view, Node 22 next to Bun, CSRF `Origin` workarounds and Vite aliases
  into `web/`.
- **Kotlin and Jetpack Compose now, SwiftUI later.** Simplest for Android alone, but phase 6 would rewrite the screens,
  the decoder and the ticket builder in Swift.
- **Flutter.** Cross-platform, but adds Dart, and the keys and push still go through platform channels.

The cost of the pick: the decoder and the ticket builder are Kotlin, not shared TypeScript with the hub. The Go test
vectors keep them in step (decision 11).

## How it works today

- **Sudo, phase 3 (phase 3):** `GET /sudo/requests` on the browser and CLI APIs lists the pending requests with `nonce`
  (the canonical request that a device signs) and `deviceOnly`. `POST /sudo/requests/:id/device-ticket` carries a device
  ticket to the node. `POST /sudo/devices` begins a device add, `DELETE /sudo/devices/:kid` a removal, and
  `POST /sudo/devices/changes/:id/device-ticket` carries the approval of a change. All need `admin`.
- **SSH vault:** `vault.json` version 2 has slots of type `prf` and `passphrase`. A slot's secret (32 bytes from PRF, or
  the passphrase) goes through HKDF or scrypt with the slot salt to a wrap key, which opens the vault private key. An
  unlock in a body is `{method, secret, credentialId?}` (`UnlockParser`).
- **Push:** `PushService` sends Web Push (VAPID, aes128gcm) to every subscription of the admins. The push routes
  (`/push/key`, `/push/subscribe`, `/push/unsubscribe`) are mounted on the browser API and on the CLI API.
- **CLI login:** a public OIDC client with PKCE and a loopback redirect. The hub checks `Authorization: Bearer <ID token>`
  on `/cli/api` only. In trusted-network mode `/cli/api` uses the same address gate as the browser.
- **Lists:** the web UI polls grants and sudo requests every 5 seconds while the page is open. It does not stream them.

## Decisions

1. **Kotlin Multiplatform and Compose Multiplatform, Android target only in this phase, minimum Android 11 (API 30).**
   API 30 gives `setUserAuthenticationParameters` for a key that needs a biometric or the device PIN for each use.
   Phones older than Android 11 are out (my call). The project is laid out for an iOS target (a `commonMain` with the
   shared code, `androidMain` with the platform code), but no iOS code is written now.

2. **Two hardware keys, made by the app.** Both live in Android Keystore, in StrongBox when the phone has it, else in
   the TEE. Neither can leave the chip.
   - The **signing key**: EC P-256, purpose sign, ES256. It signs sudo tickets and device changes. It is the phone's
     device key of phase 3, with its `kid` and fingerprint.
   - The **vault key**: AES-256-GCM. It encrypts a random 32-byte **slot secret** that the app makes once and keeps
     only in encrypted form in the app's storage. To open the vault, the app decrypts the slot secret and sends it as
     the unlock, like a PRF output.
   - Each use of either key needs a biometric check or the device PIN, bound to that one operation through
     `BiometricPrompt.CryptoObject` (a `Signature` or a `Cipher`). There is no time window in which the key is open.
   - Why not ECDH with the hub, as the idea doc suggested: it gives the hub the same 32 bytes in the end, adds a key
     agreement path whose biometric binding needs newer Android versions, and gains nothing, because adding a slot
     needs an existing unlock in both designs. An AES key with a `Cipher` crypto object works on every phone from
     Android 11.

3. **The SSH slot is a new slot type, `device`.** It works like `prf`: HKDF over the secret with the slot salt, but
   with its own info string, `claude-rc ssh wrap device`, and the secret must be exactly 32 bytes. It has no credential
   id. An unlock from the app is `{method: "device", slotId, secret}`. Widening the slot type touches
   `deriveWrapKey` (today anything that is not `prf` goes to scrypt), `findSlot` (a `slotId` branch), `hasSlotFields`,
   `readSlot`, `makeSlot`, `parseSlotBegin`, `UnlockSecret`, `UnlockParser` and the web types. A `device` slot counts
   toward the limit of 10 slots.
   - `GET /ssh/status` keeps `method` for old clients, and never reports `device` there: `method` names the first slot
     that is not a `device` slot.
   - A hub still on `keys.json` (vault version 1) has no slots, so the app requires `vaultVersion: 2` and otherwise
     says "Move the keys to the vault first".

4. **A phone joins the vault through a pending slot that the owner confirms on the web.** The phone cannot unlock the
   vault before it has a slot, so another slot must approve it. This extends the pending slots that `SshVaultStore`
   already keeps for `beginSlot` (5 minutes):
   1. The app calls `POST /ssh/unlock/slots/pending` with `{name, secret}`. The handler calls `beginSlot("device")`
      and keeps, on that pending entry, a copy of the secret (copied out of the request bytes, which `UnlockParser`
      zeroes when the request ends) and a `code` of 6 random digits. It answers `{id, code}`. The pending id becomes
      the slot id. The entry lives 10 minutes, and at most 3 phone entries wait at once.
   2. The web UI shows the pending phone on the Unlock methods card, with its name and code, from `GET /ssh/unlock`
      (role `admin`, not `/ssh/status`, which `write` users can read). The owner checks the code against the phone and
      confirms with an existing slot (passkey or passphrase): `POST /ssh/unlock/slots/:id/confirm` with `{unlock}`.
      The hub opens the vault, wraps it for the new slot with the pending secret, opens it again with that secret as a
      check, saves, and zeroes the pending secret. On expiry the secret is zeroed too.
   3. The app polls `GET /ssh/unlock` until its id appears as a slot, or the entry is gone.
   4. The app never runs the first SSH setup. A hub with no slots is set up on the web first. This keeps the vault from
      holding only a `device` slot before the forward-compatible reader of decision 16 has shipped.

   The hub sees the slot secret here, as it sees a PRF output at every unlock. The code only stops the owner from
   confirming a pending slot of someone else. It is not a secret.

5. **The phone joins the sudo signers through the device change of phase 3.** The app calls `POST /sudo/devices` with
   its name, the public JWK of its signing key and an explicit `approver` (phase 3). The hub's default approver is the
   request user, which is `trusted-network` in that mode and is refused by the nodes, so the app never relies on it. The
   app offers the approver names of the signers that `GET /sudo/devices` lists, or a typed name when there are none,
   and stores the choice for the ticket `sub`. The change then needs an approval from a signer that the
   nodes already trust: authentik's page, or another phone. The app shows its own fingerprint in large type, so the
   owner can compare it on the approval page. A node with no signer at all takes the phone at install
   (`--device-key`), and the app can export its public key for that: a share sheet with the JWK file, and the
   fingerprint to type into `--device-fingerprint`.

6. **One Set up this phone flow does both.** After login, the app makes both keys, names the phone (default: the
   phone's model), and offers both steps on one screen, each with its own state: "SSH unlock: waiting for you to confirm
   on the web" and "Sudo: waiting for approval". Either step can be skipped, for an owner who uses only one feature.

7. **The app logs in like the CLI.** It uses the CLI's public OIDC client with PKCE, in a Custom Tab, and a
   private-use redirect `io.github.kbirger.clauderc:/oauth` (RFC 8252). It calls `/cli/api` with the ID token. On a hub
   in trusted-network mode it needs no login, because `/cli/api` uses the address gate. So the app adds no new login
   path to the hub.
   - The login uses AppAuth-Android in `androidMain`. The token store and the refresh are shared code behind a small
     platform interface. The refresh token is encrypted with a third Keystore key that needs no biometric. Deny from a
     notification uses the same client while the app's screens are closed (decision 9).
   - The API client is Ktor in `commonMain`. It sends no `Origin` header, and sends `content-type: application/json` on
     every write, `DELETE` included. The hub's CSRF check refuses any `Origin` other than `public_url`, so this matters.
     The hub needs no CORS, because there is no browser origin.
   - authentik: `claude-rc-launcher authentik setup` adds the redirect to the CLI provider, after the loopback one.
     Redirects are compared in order, so an existing hub shows drift until setup runs again.
   - Other IdPs: the owner adds the redirect once. `docs/authentication.md` says how.
   - Trusted-network mode works only where the phone's address is in `trusted_peers` and no proxy sits in between, so
     on the LAN or Tailscale, not on mobile data. Android refuses plain `http` by default, so the app carries a
     network security config that allows clear text only for the hub address the owner typed, after a warning.
   - A phone's refresh token gives the full role of its user on `/cli/api`, as the CLI's does. `docs/security.md` says
     so.

8. **Push: UnifiedPush with the embedded FCM distributor, and no relay (verified by the spike of 2026-12-15).** FCM accepts standard Web
   Push (RFC 8030 and 8291) signed with a VAPID key, which is what the hub already sends. The UnifiedPush Android
   library registers the app with FCM under the hub's VAPID public key and returns a Web Push endpoint and keys. The app
   posts them to `/cli/api/push/subscribe`, and `PushService` treats the phone like a browser. The hub needs no Firebase
   credential, and the project runs no relay. A phone with another UnifiedPush distributor (for example ntfy) uses that
   one instead, with no Google at all.
   - Google does not document Web Push into FCM for apps. UnifiedPush and Firefox rely on it. So the first task of the
     plan is a spike that proves it end to end with the hub's own `web-push` sender. The spike also answers whether the
     embedded distributor needs a Firebase project config compiled into the APK. If it does, the project owns one
     (free) Firebase project and its config goes in the release secrets, which the owner decides then. If the spike
     fails, the fallback is the relay of the idea doc, and this decision comes back to the owner.
   - While the app is open it polls the requests every 5 seconds, as the web UI does. There is no live stream in this
     phase.

9. **Notifications.** The app shows one notification for each request, with the request's `tag`, and removes it
   quietly on the close message. It shows the hub's `title` and `body` as they are today. A sudo push deliberately
   carries no command (phase 3), so the command shows only in the approve sheet, decoded by the app.
   - **Approve** opens the approve sheet. It never signs from the notification, because the owner must see what is
     signed and the key needs the biometric prompt.
   - **Deny** works from the notification, with no unlock, through the native client of decision 7. Denying is
     harmless.
   - The hub also pushes for a pending device change, so a second phone can approve a new one. `SudoChangeService`
     gets the push service. The message has `changeId` and the tag `change-<id>`, and a close message follows the
     approval, the denial and the expiry.

10. **The app shows what it signs from its own code.** For sudo, the app decodes the canonical request (versions 1, 2
    and 3) itself and shows the node, the user, the run-as user, the folder, the command and the expiry. It never shows
    a summary that the hub wrote. Control characters, line breaks and bidi marks in any decoded field show as visible
    escapes (for example `\n` and `‮`), because the request vectors hold such commands.
    For a device change it shows the operation, the device name, the short fingerprint and the node list from the
    decoded `nonce`, and the warning "This lets the device approve every sudo command on these nodes". The app computes
    the fingerprint from the key in the `nonce`, and never takes the hub's `fingerprint` field. Node names are the hub's
    display names next to the signed node ids, and only the ids are signed.
    For SSH it shows the grant from the hub's list, and says plainly that the hub decides which key the unlock opens
    (the vault model of phase 2).

11. **The ticket is built in shared Kotlin and signed by the platform key (phase 3).** `commonMain` builds the JWS
    header (`alg` ES256, `kid`) and claims (`iss` `claude-rc-device`, `aud` `claude-rc-elevate`, `sub`, `nonce`, `iat`,
    `exp`), and decodes canonical requests v1, v2 and v3. Both are tested against the Go vectors in
    `elevate/internal/request/testdata/` (read by the Kotlin tests from the repo), and against tickets that the phase 3
    software signer (`scripts/dev/sudo-device-sign.ts`, not pushed yet) makes for a fixed key and time, so the app, the
    script and the helper agree byte for byte. The lifetime follows the version: a sudo ticket (versions 1 and 2) keeps
    the 5-minute rule and `exp` within the request's `exp`; a device change (version 3) follows the 24-hour `iat` window
    of phase 3 decision 7. The platform key gets only the bytes of the signing input, shows the biometric prompt, signs,
    and returns the signature in JWS form (raw `r || s`, 64 bytes, converted from DER). `sub` is the approver stored at
    decision 5.

12. **Fixed code.** The app loads no remote code and has no web view. Dashboard opens the hub in a Custom Tab, where
    the owner's cookie and passkeys work as in Chrome, outside the app's process.

13. **Distribution: a signed APK on GitHub releases.** The release workflow gets an Android job that builds a release
    APK, signs it with a project key kept in the repository secrets, and attaches it with its SHA-256 next to
    `SHA256SUMS`. Obtainium can follow the releases. The app has its own version. It reads `GET /cli/config`, which
    gains capability flags, `approver: {api: 1, sshDevice: true, sudoDevices: <bool>}`, in both the OIDC and the
    trusted-network answers. `sudoDevices` is true when the hub has the phase 3 device routes. The SSH part can ship
    before phase 3, so one version number would not say enough. A missing field asks for a hub update, and a false
    flag hides that half of the setup. Play and F-Droid are later work.

14. **Remove this phone.** The app's settings start the sudo removal (`DELETE /sudo/devices/:kid`, approved like an
    add) and show its state. Phase 3 refuses a removal that would leave a node with no signer, and the app shows that
    refusal with the node names. Slot removal stays on the web, because it needs another slot's unlock, so the app
    links to the Unlock methods card. The app deletes its keys only after both are done, or when the owner insists.
    A lost phone is removed from the web UI, and the docs repeat the advice of phase 3: on a hub that may be
    compromised, also remove it on each node with `elevate devices remove`, and rotate the vault.
    - A vault rotation or a recovery removes every slot but one, the phone's included, with no message to the phone.
      So the app checks at each start that its slot is still listed, and offers to join again when it is not.
    - Removing the screen lock wipes keys that need user auth. The app then shows "This phone's keys are gone" and the
      setup again.

15. **Biometric or device PIN (owner decision, 2026-12-15: the PIN is fine).** Each key use accepts a strong biometric or the device
    PIN (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`). Without the PIN, a broken sensor locks the owner out. With the PIN, a
    person who knows it and holds the unlocked phone can approve. The keys are made with
    `setInvalidatedByBiometricEnrollment(false)`, because Android's default would wipe them when a fingerprint is
    added, and the PIN is accepted anyway, so invalidation adds nothing.

16. **A vault reader that keeps unknown slots, shipped first.** Today `readSlot` drops a slot type it does not know,
    and `parse` treats a vault with no known slot as empty. So an older binary that meets a `device` slot loses it at
    its next write, and if that were the only slot, it would show the SSH setup and a new setup would overwrite every
    target key. To make this safe:
    - The hub task that comes first keeps a slot of an unknown type as opaque data: it never opens with it, lists it
      as `unknown`, and writes it back unchanged. It also treats a file with `vaultPublicKey` as set up, whatever its
      slots, so `POST /ssh/setup` refuses to overwrite it. This change ships in a release before any hub accepts a
      `device` slot.
    - The app never makes a `device` slot the only one (decision 4), and the web refuses to remove the last slot that
      is not a `device` slot, so the browser always keeps a way in. Rotation from the phone is not offered.
    - The release notes say that a downgrade below the release with the new reader loses the phone slots, and the
      commit carries a `MANUAL-UPDATE` footer only if the owner wants the update button held.

## The app

```
app/                      Kotlin Multiplatform project, Gradle with the wrapper checked in
  shared/
    src/commonMain/       screens (Compose Multiplatform), API client (Ktor), request decoder, ticket builder,
                          fingerprint, token store, the interfaces of the platform parts
    src/commonTest/       decoder and ticket tests against the Go vectors and the signer script's tickets
    src/androidMain/      Keystore keys, BiometricPrompt, AppAuth login, UnifiedPush, notifications
  androidApp/             the Android application module: manifest, activity, network security config
```

- **UI.** Compose Multiplatform with Material 3, themed close to the web UI's colours and type. The screens are
  simple lists and sheets, so no component library beyond Material is needed. The web UI's shadcn-svelte rules do not
  apply to `app/`.
- **Platform interfaces** in `commonMain`, with Android implementations in `androidMain` (and iOS ones in phase 6):
  - `DeviceKeys`: `create`, `publicKey`, `sign(bytes, prompt)`, `slotSecret(prompt)`, `remove`, `info` (StrongBox or
    TEE).
  - `PushChannel`: wraps the UnifiedPush connector and the embedded FCM distributor: `register(vapidKey)`,
    `unregister`, a flow of new endpoints and messages. The Android side posts the notifications itself, so a message
    shows when the app is closed.
  - `LoginBrowser`: the OIDC login in a Custom Tab (AppAuth-Android).
  - `SecureStore`: the encrypted token and settings store.
- **No third-party code near the keys.** Keystore, BiometricPrompt and the JWS assembly are written in the repo. Ktor,
  kotlinx.serialization, AppAuth-Android and the UnifiedPush libraries are the only outside dependencies.
- **Toolchain.** The rest of the project still needs only Bun. Building or testing the app needs JDK 21 and the
  Android SDK, and Gradle comes from the checked-in wrapper. The root `bun run test`, `typecheck` and `lint` do not
  touch `app/`. A separate CI job runs `./gradlew check` (unit tests, ktlint and detekt with rules in the spirit of
  `CLAUDE.md`: names of two characters or more, low complexity) and builds the debug APK when `app/`, the Go vectors
  or the signer script change. `CLAUDE.md` gets an `app/` line under Commands, and `docs/development.md` a section.
- **Screens.**
  - Connect: the hub address, typed or scanned from a QR code on the web UI's new Phone app card, then the login.
  - Set up this phone (decision 6).
  - Requests: the pending sudo requests, SSH grants and device changes, newest first.
  - Approve sheets: sudo, SSH (with the minutes choice of the web sheet), device change.
  - This phone: the name, the short fingerprint, the slot, the notification state with a Test button, Remove this
    phone, Dashboard.

## Hub and web UI

- First, the forward-compatible vault reader of decision 16.
- `vault.json`: slot type `device`. `UnlockParser`: method `device` with `slotId`. `deriveWrapKey`: the `device` info
  string.
- `POST /ssh/unlock/slots/pending` (`admin`): `{name, secret}`, answers `{id, code}`.
  `POST /ssh/unlock/slots/:id/confirm` (`admin`): `{unlock}`. `GET /ssh/unlock` (`admin`) lists the pending phones with
  name and code, never the secret.
- `GET /cli/config` adds the `approver` capability flags of decision 13, in both answers.
- `PushMessage` adds `changeId`. `SudoChangeService` pushes for a pending device change and closes it (decision 9).
- authentik setup adds the app redirect to the CLI provider.
- Web UI: Unlock methods shows `device` slots as "Phone" and the pending phone with its code and a Confirm button.
  Settings gets a Phone app card with the APK link, the hub address as a QR code, and the redirect to add for a
  non-authentik IdP.
- Handlers follow `CLAUDE.md`: parse, one call of `SshUnlockService`, map the result.

## Dependencies on phase 3

These are the points where a change in the phase 3 hardening means rework here. The plan lists them again.

| What the app uses                                                                                           | Where it comes from                                | Effect of a change                                     |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------ |
| Device ticket claims and header (`iss`, `aud`, `sub`, `nonce`, `iat`, `exp`, `kid`, ES256)                  | phase 3 decision 2                                 | The Kotlin ticket builder and its tests change         |
| `kid` and fingerprint (`d-` + 16 hex of the SHA-256 of `{crv,kty,x,y}`)                                     | phase 3 decision 9, `server/src/sudo/devicekey.ts` | The Kotlin fingerprint and its test                    |
| Canonical requests v1, v2, v3 and their vectors                                                             | `elevate/internal/request`                         | The decoder's vector tests fail first                  |
| `GET /sudo/requests` with `nonce` and `deviceOnly`                                                          | phase 3 hub routes                                 | The requests screen                                    |
| `POST /sudo/requests/:id/device-ticket`                                                                     | phase 3                                            | The sudo approve sheet                                 |
| `POST /sudo/devices`, `DELETE /sudo/devices/:kid`, the change list and `/devices/changes/:id/device-ticket` | phase 3                                            | The setup and removal screens                          |
| The `approver` field of `POST /sudo/devices` and the signers listed by `GET /sudo/devices`                  | phase 3 device routes                              | The approver choice and the ticket `sub`               |
| The software signer `scripts/dev/sudo-device-sign.ts` (not pushed yet)                                      | phase 3 task 12                                    | Its tickets are the golden tests of the Kotlin builder |
| Version 3 lifetime: the 24-hour `iat` window                                                                | phase 3 decision 7                                 | The change ticket's `iat` and `exp`                    |
| The change ticket that the hub now checks before it queues it                                               | phase 3 hardening                                  | None if the ticket format stays                        |

The app shell, its platform parts, the vault slot, login and push depend only on `main`. So the plan can build them and
the push spike first, and the sudo screens once phase 3 has merged.

## Docs

- New `docs/android-app.md`: install from the release, Obtainium, the setup flow, the redirect for a non-authentik IdP,
  what the app trusts and what it does not (decision 10, SSH trust unchanged), removing a phone.
- `docs/security.md`: the phone keys, per-use biometric binding, the fixed code rule, the hub seeing the slot secret,
  push through FCM (Google sees when a message arrives and its size, never its content, which is encrypted).
- `docs/ssh-delegation.md`, `docs/sudo-approval.md`, `docs/api.md`, `docs/web-ui.md`, `docs/authentication.md`: the
  parts above.
- `docs/development.md`: how to build the app (JDK, Android SDK), the signing secrets, the Android release job.

## Tests

- `commonTest`: the decoder against every Go vector; the builder's ticket for a fixed key and time equals the signer
  script's, and verifies with the public key; fingerprint and `kid` of a fixed key.
- Hub, vault reader: a file with an unknown slot type loads, lists it as `unknown`, and writes it back unchanged; a file
  with `vaultPublicKey` and only unknown slots counts as set up, and `POST /ssh/setup` refuses it.
- Hub: the `device` slot (open, wrong secret, a secret that is not 32 bytes, limit of 10, `method` in `/ssh/status`
  never `device`); pending phones (expiry after 10 minutes, at most 3, a confirm with a wrong unlock leaves nothing,
  the pending secret zeroed after confirm and on expiry, a confirm of an unknown id); the last non-device slot cannot
  be removed; the push and close of a device change; the `approver` flags in both `/cli/config` answers.
- App (Compose UI tests in `commonTest`): the approve sheets show the decoded request and never a hub summary; control and bidi characters show
  escaped; a version 3 request shows the warning and the fingerprint computed from the `nonce`; an old hub without
  `approver` shows the update message; `sudoDevices: false` hides the sudo step; a missing slot offers to join again.
- Platform parts: unit tests for the DER to raw conversion, the key specs (per-use auth,
  `setInvalidatedByBiometricEnrollment(false)`) and the API client (no `Origin`, JSON content type on every write); an
  instrumented test on an emulator that signs and verifies (the emulator has no StrongBox, so `info` says TEE).
- End to end, by hand on the owner's phone, recorded in the code PR: set up the phone; confirm the slot on the web;
  approve an SSH grant with the phone; add the phone as a sudo signer through authentik; approve `claude-rc sudo -- id`
  on kirhub with the phone; a notification with the app closed; Deny from the notification; remove the phone.

## Settled with the owner

- **Application id (2026-12-15).** `io.github.kbirger.clauderc`, with the redirect scheme `io.github.kbirger.clauderc:/oauth`.
  It follows the reverse-domain rule on the GitHub Pages domain that the owner controls. It cannot change after the
  first release without a new install.
- **Device PIN (2026-12-15).** Accepted for approvals, as in decision 15.
- **APK signing key (2026-12-15).** The keystore lives in the GitHub Actions secrets, and CI signs the release APK. The
  owner keeps an offline backup in Bitwarden, because GitHub never gives a secret back and a lost key means every user
  installs the app again. Play App Signing is added only if the app is ever listed on Play.

## Non-goals

- iOS (phase 6) and SSH certificates (phase 5).
- Google Play, F-Droid, and a push relay that the project runs (unless the spike fails).
- The full dashboard in the app, a live stream to the app, and widgets.
- Key attestation checks. The app shows whether its keys are in StrongBox or the TEE, but the hub and the nodes do not
  verify an attestation chain in this phase.
- More than one hub in one app.

## Open questions

- None. The push spike (`docs/superpowers/spikes/2026-12-15-unifiedpush-fcm.md`) showed that no Firebase project is
  needed.

## Builder check (2026-12-15)

A review against the code of `main` and of the phase 3 branch found 16 points. All are folded in above: the clash with
the existing pending slots and the zeroed request secrets (decision 4), the downgrade that could lose the vault
(decision 16), the `device` wrap path and `method` for old clients (decision 3), the push without the command
(decision 9), Deny with the app closed and the CSRF `Origin` check (decision 7), the explicit approver (decision 5), the
toolchain (The app), the version 3 details and escaped output (decisions 10 and 11),
capability flags (decision 13), removal limits and lost keys (decision 14), and the Keystore flag (decision 15). The
switch from Capacitor to Kotlin Multiplatform afterwards made the web view, CORS and shared TypeScript points moot.
