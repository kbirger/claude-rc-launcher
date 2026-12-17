# Android Approver App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Android app, set up once, makes the phone a sudo signer (phase 3 device tickets) and an SSH vault slot, and gets native notifications with Approve and Deny.

**Architecture:** First a spike proves push into the app with the hub's own Web Push sender. Then the hub learns a vault that keeps unknown slots, the `device` slot type, pending phone slots that the web confirms, and capability flags. Then the Kotlin Multiplatform app: shared Kotlin for the decoder, the ticket builder, the API client and the screens, and Android parts for the Keystore keys, login and push. The sudo parts come last, once phase 3 has merged, because they depend on its formats and routes.

**Tech Stack:** Bun and TypeScript (Hono, `bun test`), SvelteKit with shadcn-svelte (Vitest), Kotlin Multiplatform with Compose Multiplatform, Ktor, kotlinx.serialization, AppAuth-Android, UnifiedPush (connector and embedded FCM distributor), Gradle with the wrapper, JDK 21, the Android SDK.

**Spec:** `docs/superpowers/specs/2026-12-15-android-approver-app-design.md` (approved 2026-12-15). Read it before any task. Decision numbers below refer to it. Phase 3: `docs/superpowers/specs/2026-12-14-device-signed-sudo-design.md` on the phase 3 branch.

## Global Constraints

- The app loads no remote code and has no web view. Dashboard opens a Custom Tab.
- Application id and redirect: `io.github.kbirger.clauderc`, `io.github.kbirger.clauderc:/oauth`. Minimum Android 11 (API 30).
- Keys (decision 2, 15): Keystore, StrongBox when present, per-use auth through `BiometricPrompt.CryptoObject`, `BIOMETRIC_STRONG | DEVICE_CREDENTIAL`, `setInvalidatedByBiometricEnrollment(false)`. Signing key: EC P-256, ES256. Vault key: AES-256-GCM guarding a random 32-byte slot secret. Token key: AES-256-GCM, no user auth.
- `device` slot (decision 3): HKDF-SHA256 with the slot salt and the info `claude-rc ssh wrap device`; the secret is exactly 32 bytes; the unlock is `{method: "device", slotId, secret}`. `GET /ssh/status` `method` never names `device`.
- Pending phones (decision 4): `POST /ssh/unlock/slots/pending` `{name, secret}` → `{id, code}` (6 digits), 10 minutes, at most 3; `POST /ssh/unlock/slots/:id/confirm` `{unlock}`; listed with name and code on `GET /ssh/unlock` (admin). The pending secret is a copy, zeroed on confirm and on expiry. The app never runs the first SSH setup.
- Every app call: no `Origin` header; `content-type: application/json` on every write, `DELETE` included.
- `GET /cli/config` gains `approver: {api: 1, sshDevice: true, sudoDevices: <bool>}` in both answers (OIDC and trusted-network).
- Exact texts: "This lets the device approve every sudo command on these nodes" (device change sheet); "This phone's keys are gone" (lost keys); "Move the keys to the vault first" (vault version 1).
- Repo code rules for the TypeScript and Svelte parts: names of two characters or more; complexity 7 (5 in `server/src/**/api/` files); a route file only connects paths to handlers; a handler parses, calls one service method and maps the result; Svelte autofixer (or svelte-check where it cannot run) after each `.svelte` change; no plain `button`/`input` outside `components/ui/`. The Kotlin parts follow ktlint and detekt with the same spirit (no one-letter names, small functions).
- Production code never knows about tests: no `real*` or `default*` builders. Name a platform part after what it talks to (`KeystoreDeviceKeys`, `UnifiedPushChannel`).
- Verify (TypeScript): `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Verify (app): `cd app && ./gradlew check assembleDebug`. A task that touches only one side runs that side.
- Do not touch the phase 3 branch. Tasks 13 to 15 start only once phase 3 has merged into `main`.
- Each task is one commit on a branch from `main`. Commit messages end with the session's attribution lines.

## Review Focus

- A downgrade of a hub that holds a `device` slot keeps the vault: an older reader with Task 2 keeps the slot as `unknown` and refuses setup (Task 2).
- A pending secret never outlives its entry, and a confirm with a wrong unlock saves nothing (Task 4).
- The app shows only what it decoded itself: no hub summary in any sheet, the fingerprint from the `nonce`, control and bidi characters escaped (Tasks 8, 14).
- The ticket bytes of the app equal the signer script's for a fixed key and time, and the helper accepts them (Task 13).
- No key use without a prompt bound to that one operation (Task 9).

---

### Task 1: Push spike

**Files:**

- Create: `docs/superpowers/spikes/2026-12-15-unifiedpush-fcm.md` (the result), a throwaway Android project outside the repo or in a scratch branch.

- [ ] **Step 1:** Make a minimal Android app with `org.unifiedpush.android:connector` and `embedded-fcm-distributor`. Register with the VAPID public key of a dev hub (`GET /cli/api/push/key`).
- [ ] **Step 2:** Post the endpoint and keys to `POST /cli/api/push/subscribe` of a dev hub (`bun run dev:local`), trigger a push (an SSH request), and record: the endpoint host, whether the message arrives with the app closed, its latency, and whether a Firebase project config (`google-services.json`) was needed.
- [ ] **Step 3:** Write the result. If push does not arrive, stop and report to the owner: decision 8 falls back to a relay. If a Firebase project is needed, report it: the owner decides on a project-owned one.
- [ ] **Step 4:** Commit `docs(spike): UnifiedPush through FCM with the hub's Web Push`.

### Task 2: A vault reader that keeps unknown slots

**Files:**

- Modify: `server/src/ssh/hub/SshVaultStore.ts`, `server/test/ssh/hub/SshVaultStore.test.ts` (or the existing test file of the store), `server/src/ssh/hub/SshTargetService.ts` (status listing)

**Interfaces:**

- Produces: `UnlockSlot` gains a variant `{type: "unknown", id, name, raw: Record<string, unknown>}` that is never opened and is written back as `raw`. `parse` treats a file with `vaultPublicKey`, `vaultRecovery` and `recoveryPublicKey` as set up even with no known slot. `setup` refuses (409, `already-set-up`) when the file is set up. Status lists an unknown slot with `type: "unknown"`.

- [ ] **Step 1:** Failing tests: a slot of type `future` loads, lists as `unknown`, survives a save byte for byte (`raw`); a file with only unknown slots is set up and `POST /ssh/setup` answers 409; an unlock never matches an unknown slot; the slot limit counts unknown slots.
- [ ] **Step 2:** Implement. Keep `hasSlotFields` for the known types; anything else with an `id` string becomes `unknown`.
- [ ] **Step 3:** Verify (TypeScript). Commit `feat(ssh): keep vault slots of unknown types`.

### Task 3: The `device` slot type

**Files:**

- Modify: `server/src/ssh/hub/wrap.ts`, `server/src/ssh/hub/SshVaultStore.ts`, `server/src/ssh/hub/SshKeyStore.ts` (`UnlockSecret`), `server/src/ssh/api/UnlockParser.ts`, `server/src/ssh/api/unlockrequests.ts`, `server/src/ssh/hub/SshKeys.ts`, `server/src/ssh/hub/SshTargetService.ts`, `web/src/lib/features/ssh/` types, the matching tests

**Interfaces:**

- Produces: `deriveWrapKey(method: "prf" | "passphrase" | "device", …)` with the `device` info string; `UnlockSecret` `{method: "device", slotId, secret}`; `findSlot` matches `device` by `slotId`; `makeSlot` and `readSlot` know `device` (no `credentialId`); `parseSlotBegin` accepts `device`; status `method` is the first slot that is not `device`.

- [ ] **Step 1:** Failing tests: wrap and open with `device`; a `device` secret of 31 or 33 bytes is refused (400); a `prf` secret never opens a `device` slot of the same bytes (different info string); `method` with a `device` first slot names the next slot; the web type accepts `device`.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Verify (TypeScript). Commit `feat(ssh): device unlock slots`.

### Task 4: Pending phones

**Files:**

- Modify: `server/src/ssh/hub/SshVaultStore.ts`, `server/src/ssh/hub/SshUnlockService.ts`, `server/src/ssh/api/hub.ts`, `server/src/ssh/api/handlers/unlock.ts`, `server/src/ssh/api/unlockrequests.ts`, `server/src/roles.ts`, tests

**Interfaces:**

- Consumes: Task 3, `beginSlot`, `PendingSlot`.
- Produces: `SshUnlockService.pendPhone(name, secret): {id, code}`, `confirmPhone(id, unlock)`, `pendingPhones(): {id, name, code, expiresAt}[]`. The pending entry keeps a copy of the secret (the request bytes are zeroed by `UnlockParser.wipe`). Routes of the Global Constraints, `admin`. Audit lines `audit ssh slot-pending id=… name=…` and `audit ssh slot-add id=… type=device`. The web refuses to remove the last slot that is not `device` (409).

- [ ] **Step 1:** Failing tests: pend then confirm opens the vault with the phone secret; a fourth pending phone is refused; a confirm after 10 minutes is 404; a wrong unlock leaves no slot and keeps the entry; the copy is zeroed after confirm and after expiry (a spy on the buffer); a confirm of an unknown id is 404; `GET /ssh/unlock` lists name and code and no secret, and needs `admin`; removing the last non-device slot is 409.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Verify (TypeScript). Commit `feat(ssh): phones join the vault through a confirmed pending slot`.

### Task 5: Capability flags and the app redirect

**Files:**

- Modify: `server/src/auth/api/handlers/cli.ts`, `server/src/authentik/` (the CLI provider redirects), tests

**Interfaces:**

- Produces: `approver: {api: 1, sshDevice: true, sudoDevices: boolean}` in both `/cli/config` answers; `sudoDevices` is false on `main` (true once phase 3's device routes exist, Task 13). The CLI provider's redirects add `io.github.kbirger.clauderc:/oauth` (strict) after the loopback one.

- [ ] **Step 1:** Failing tests for both answers and for the redirect list (order included).
- [ ] **Step 2:** Implement. Verify (TypeScript). Commit `feat(auth): approver capability flags and the app redirect`.

### Task 6: Web UI for phones

**Files:**

- Modify: the Unlock methods card under `web/src/lib/features/ssh/`, the Settings page; Create: a Phone app card in `web/src/lib/features/` (name it after the feature), tests

**Interfaces:**

- Consumes: Tasks 3 and 4.
- Produces: `device` slots show as "Phone"; pending phones show with name, code and a Confirm button that runs the existing unlock helper and calls the confirm route. The Phone app card shows the APK link (latest release), the hub address as a QR code, and, for a hub that is not on authentik, the redirect to add. Find components with the shadcn-svelte MCP first; add a missing one with `bun run shadcn-svelte add`. A QR code library is the only new dependency; pick one with no runtime network use.

- [ ] **Step 1:** Failing Vitest tests: the phone row, the pending row and its confirm call, the card with and without authentik.
- [ ] **Step 2:** Implement. Autofixer or svelte-check. Verify (TypeScript). Commit `feat(web): phones in Unlock methods and the Phone app card`.

### Task 7: App skeleton and CI

**Files:**

- Create: `app/` (Gradle wrapper, `settings.gradle.kts`, `shared/`, `androidApp/`), `app/detekt.yml`, `.github/workflows/app.yml`; Modify: `CLAUDE.md` (an `app/` line under Commands), `docs/development.md`, `.gitignore`

**Interfaces:**

- Produces: an app that starts and shows the Connect screen; `./gradlew check` runs unit tests, ktlint and detekt; `app.yml` runs on changes to `app/**`, `elevate/internal/request/testdata/**` and the signer script, with JDK 21 and the Android SDK, and uploads the debug APK as an artifact.

- [ ] **Step 1:** Make the project with the platform interfaces of the spec (`DeviceKeys`, `PushChannel`, `LoginBrowser`, `SecureStore`) as empty `commonMain` interfaces.
- [ ] **Step 2:** Verify (app). Commit `feat(app): Kotlin Multiplatform skeleton and its CI`.

### Task 8: Request decoder and fingerprint

**Files:**

- Create: `app/shared/src/commonMain/.../request/` (decoder of versions 1, 2, 3), `.../device/Fingerprint.kt`, `.../text/Visible.kt`, `commonTest` tests

**Interfaces:**

- Produces: `decodeRequest(nonce: String): DecodedRequest` (sealed: `SudoRequest` v1/v2, `DeviceChange` v3) that refuses any form that is not canonical; `fingerprint(key)`, `deviceId(key)`, `shortFingerprint(full)` equal to `server/src/sudo/devicekey.ts`; `visible(text)` that escapes control and bidi characters.

- [ ] **Step 1:** Failing tests: every vector of `elevate/internal/request/testdata/vectors.json` (and `change-vectors.json` once on `main`; until then, a copy from the phase 3 branch under `commonTest` resources, removed in Task 13) decodes or is refused as the Go helper does; a fixed key's fingerprint and id; `visible("a‮b")` and `visible("a\nb")`.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): decode canonical requests and device fingerprints`.

### Task 9: Keystore keys

**Files:**

- Create: `app/shared/src/androidMain/.../keys/KeystoreDeviceKeys.kt`, `.../keys/Der.kt`, tests (unit and instrumented)

**Interfaces:**

- Produces: `KeystoreDeviceKeys : DeviceKeys` with the key specs of the Global Constraints; `sign(bytes, prompt): ByteArray` (64-byte `r || s`); `slotSecret(prompt): ByteArray` (decrypts the stored 32 bytes); `info(): KeyInfo` (StrongBox or TEE); a `KeysGone` result when Android has wiped the keys.

- [ ] **Step 1:** Failing tests: DER to raw for short and long `r` and `s`; the key spec builders set per-use auth and `setInvalidatedByBiometricEnrollment(false)`; an instrumented test on an emulator that signs and verifies with the public key.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): signing and vault keys in Android Keystore`.

### Task 10: Login, store and API client

**Files:**

- Create: `app/shared/src/commonMain/.../api/HubClient.kt`, `.../auth/Session.kt`, `app/shared/src/androidMain/.../auth/AppAuthLoginBrowser.kt`, `.../store/KeystoreSecureStore.kt`, `androidApp` network security config, tests

**Interfaces:**

- Produces: `HubClient` (Ktor) for `/cli/config`, `/cli/api/ssh/*`, `/cli/api/push/*`, `/cli/api/sudo/*`, with the header rules of the Global Constraints and a refresh on 401; trusted-network mode with no token; an `http` hub allowed only for the typed address after a warning.

- [ ] **Step 1:** Failing tests with a Ktor mock engine: no `Origin`, JSON content type on `DELETE`, one refresh on 401, trusted-network sends no `Authorization`, a hub without `approver` gives `HubTooOld`.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): login like the CLI and the hub client`.

### Task 11: Push and notifications

**Files:**

- Create: `app/shared/src/androidMain/.../push/UnifiedPushChannel.kt`, `.../push/Notifications.kt`, tests

**Interfaces:**

- Consumes: Task 1's result, Task 10.
- Produces: registration with the hub's VAPID key and `POST /push/subscribe`; one notification per `tag`, removed on `close`; Approve opens the sheet; Deny calls the deny route with no unlock and works with the app closed; a Test button.

- [ ] **Step 1:** Failing tests: message to notification (title, body, tag, actions); a close message cancels by tag; Deny for a grant, a sudo request and a device change hits the right route.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): native notifications through UnifiedPush`.

### Task 12: Screens without sudo

**Files:**

- Create: the Connect, Set up this phone (SSH step), Requests (SSH grants), SSH approve sheet and This phone screens in `commonMain`, Compose UI tests

**Interfaces:**

- Consumes: Tasks 4, 9, 10, 11.
- Produces: setup that pends the slot, shows the code and polls `GET /ssh/unlock`; "Move the keys to the vault first" on a version 1 vault; the SSH sheet with the minutes choice and the note that the hub picks the key; This phone with name, short fingerprint, slot, notifications, a link to the web for slot removal, Dashboard; a start check that offers to join again when the slot is gone; "This phone's keys are gone".

- [ ] **Step 1:** Failing UI tests for each state above.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): connect, SSH setup and SSH approvals`.

### Task 13: Sudo plumbing (after phase 3 merges)

**Files:**

- Modify: `app/shared/.../ticket/` (Create), `server/src/auth/api/handlers/cli.ts` (`sudoDevices`), `server/src/push/PushService.ts` (`changeId`), `server/src/sudo/hub/SudoChangeService.ts` and its wiring, tests

**Interfaces:**

- Consumes: phase 3 on `main`, its signer script.
- Produces: `buildTicket(kind, nonce, kid, sub, now)` with the lifetimes of decision 11; golden tests against tickets of `scripts/dev/sudo-device-sign.ts` for a fixed key and time; `sudoDevices: true` when the device routes exist; the push and close of device changes (`change-<id>`). Remove the copied change vectors of Task 8.

- [ ] **Step 1:** Re-read the phase 3 spec as merged and the dependency table of the spec. Note any format change in the commit message.
- [ ] **Step 2:** Failing tests: golden tickets for v1, v2 and v3; the v3 `iat` window; the change push and its three close cases; the flag.
- [ ] **Step 3:** Implement. Verify (both). Commit `feat(sudo): device tickets from the app and pushes for device changes`.

### Task 14: Sudo screens

**Files:**

- Create: the sudo step of Set up this phone, the sudo approve sheet, the device change sheet, the removal flow, the key export share sheet, Compose UI tests

**Interfaces:**

- Consumes: Tasks 8, 9, 13.
- Produces: the approver choice (from `GET /sudo/devices`, or typed); `POST /sudo/devices` with `approver`; the sheets of decision 10 with only decoded data; the removal with the "no signer left" refusal shown per node; the JWK export and fingerprint for `--device-key`; the sudo half hidden when `sudoDevices` is false.

- [ ] **Step 1:** Failing UI tests: a sudo sheet shows the decoded command escaped and no hub text; a v3 sheet shows the warning and the fingerprint from the `nonce`; the refusal per node; `sudoDevices: false`.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): sudo approvals and device changes`.

### Task 15: Release job and docs

**Files:**

- Modify: `.github/workflows/release.yml`, `docs/security.md`, `docs/ssh-delegation.md`, `docs/sudo-approval.md`, `docs/api.md`, `docs/web-ui.md`, `docs/authentication.md`, `docs/development.md`; Create: `docs/android-app.md`

**Interfaces:**

- Produces: an Android job that builds the release APK, signs it with the keystore from the repository secrets (`ANDROID_KEYSTORE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`), and attaches it with its SHA-256 in `SHA256SUMS`; it skips with a notice when the secrets are missing (dry run and test builds). Docs as listed in the spec.

- [ ] **Step 1:** Run the release workflow as a dry run on the branch and check the APK artifact and checksum.
- [ ] **Step 2:** Commit `feat(release): signed Android APK, and the app docs`.

### Task 16: Hand test

- [ ] **Step 1:** With a test build on aihub and kirhub (the owner's yes first), run the end-to-end list of the spec's Tests section on the owner's phone and record the results in the code PR.

### Task 17: Follow the system theme

Added by the owner on 2026-12-15, after the hand test of the SSH half.

**Files:**

- Create: `AppTheme` in `commonMain` with an `expect` color scheme, the Android `actual`, `values/themes.xml` and `values-night/themes.xml` in `androidApp`
- Modify: `App.kt`, `CrashReport.kt`, `AndroidManifest.xml`

**Interfaces:**

- Produces: every screen in light or dark colors after the system setting, also the window before Compose draws and the system bar icons. On Android 12 and later the colors come from the wallpaper (dynamic color).

- [ ] **Step 1:** A host test that the scheme for dark and light differ in background lightness.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): follow the system light or dark theme`.

### Task 18: The dashboard inside the app

Added by the owner on 2026-12-15.

**Files:**

- Create: an `expect` `HubDashboard` composable in `commonMain` and its Android `actual` on a `WebView`
- Modify: `MainScreen.kt` (a third tab, Dashboard), `ThisPhoneScreen.kt` (the Dashboard button opens the tab)

**Interfaces:**

- Produces: the hub's web UI in a `WebView` tab, which keeps its page and cookies while the app runs; Back goes back in the page first; links to other sites and other schemes open in the browser; an "Open in browser" action for steps that need a passkey.
- Limit: a `WebView` has no passkeys (WebAuthn needs the hub's Digital Asset Links for this app). The login of the web UI works with a password, and passkey steps of the web (adding a passkey, a passkey unlock) must use the browser.

- [ ] **Step 1:** A host test for the rule of which URLs stay in the tab.
- [ ] **Step 2:** Implement. Verify (app). Commit `feat(app): the dashboard in a tab`.

## Order and branches

Tasks 1 to 12 depend only on `main` and can start now. Task 2 should reach a release before any hub accepts a `device` slot (decision 16), so ship it in the next release even if the rest waits. Tasks 13 and 14 wait for phase 3 on `main`. Task 15 and 16 come last. Tasks 17 and 18 depend only on Task 12 and can go before 13.
