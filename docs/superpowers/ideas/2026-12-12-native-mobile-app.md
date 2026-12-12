# Native mobile app: ideas

Date: 2026-12-12. Status: idea only. Nothing is built. This is not a spec.

## Why

Two problems led to this question.

- Notifications are fragile. They are Web Push through the service worker of the web UI. On 2026-12-12 the push messages stopped on the owner's phone. The hub had lost the subscription, and the Notifications switch stayed gray because `change()` waits for `serviceWorker.ready` with no time limit. A force close of the app fixed it.
- The approvals run code that the hub serves. The SSH unlock and the sudo approval are the most sensitive steps of the product. Today the browser gets the code of these steps from the hub each time. A native app could ship its own approval and crypto code, so that a changed hub cannot change it. At the least, a native app could get better passkey and PRF support than a browser.

The question is whether iOS and Android apps that reuse the SvelteKit UI fix these problems, which framework fits, and what it costs.

## How it works today

This section comes from reading the code and the docs on 2026-12-12.

### The web UI

- The UI is a SvelteKit single-page app. It uses `@sveltejs/adapter-static` with a fallback `index.html` (`web/kit.config.ts`). The hub embeds the build and serves it from its own origin.
- The browser logs in with an OIDC session cookie, or with the JWT of the authentik proxy outpost (`proxy-jwt`), or with no login in `trusted-network` mode. The CLI uses `Authorization: Bearer <ID token>` on `/cli/api` only. Read [Authentication and authorization architecture](../../auth-architecture.md).
- Live data comes over SSE streams from the hub, with wire types in `shared/contracts/`.

### Push

- `server/src/push/PushService.ts` holds one VAPID key pair and the subscriptions of the admins, at most 20 devices for each user. It sends with the `web-push` package, TTL 600 seconds, urgency high.
- The hub pushes only for SSH requests and sudo requests, and a close message when a request ends.
- `web/src/service-worker.ts` shows the notification. On Android Chrome it has Open and Deny buttons. Safari and iOS show no buttons. Chrome needs a visible notification for each push, so a close message can flash.
- On iOS, Web Push works only for a web app that was added to the home screen.

### SSH unlock

- The hub makes one Ed25519 key for each target and keeps it locked in `<state_dir>/ssh/keys.json`.
- With a passkey, the browser asks the passkey for the PRF output of a salt for each target (`web/src/lib/features/ssh/prf.ts`). It sends the 32 bytes to the hub. The hub derives the wrap key with HKDF-SHA256 and opens the key with AES-256-GCM. The other unlock is a passphrase with scrypt. A recovery code (an X25519 key) opens a second copy.
- The passkey has the hub host name as its relying party ID (`rpId: location.hostname`). If the hub name changes, the passkey stops working.
- A test on 2026-11-23: a native Android passkey in Chrome gave a PRF secret. A Bitwarden passkey gave none.
- The hub holds the open key in memory while a grant is active. The hub is trusted with the key during a grant in any design where the hub signs.

### Sudo approval

- The hub redirects the phone to authentik. Authentik shows the command, asks for the passkey and signs an ID token whose nonce is the request. The helper on the node checks that ticket against the pinned key of authentik. The hub never signs. Read [Sudo approval](../../sudo-approval.md).
- Known pains from `docs/security.md`: the ticket shows `amr: ["pwd"]` also after the passkey, so the helper cannot see that a passkey was used. A failed passkey answer makes the authentik page ask again, which can become a stream of prompts on a phone. A request is at most 5632 bytes, because it travels in the URL.
- Sudo approval needs authentik. A hub in `trusted-network` mode or with another IdP has no sudo approval.

## What a tampered UI can do today

This matters because it decides how much a native app gains.

- SSH: the browser code chooses the salt, and the hub tells it which salt. A changed UI can show "target A for 10 minutes" and ask the passkey for the salt of target B. One tap then opens a key that the owner did not mean to open. A changed hub can also simply keep a key after a grant ends, because it holds the open key. So for SSH, a native app stops the first attack but not the second.
- Sudo: the approval page is authentik's page, not the hub's. A changed hub UI cannot change what authentik shows, and a passkey cannot be used on another origin. The helper checks that the ticket holds its own request, so a swapped request gives a useless ticket. The sudo flow already does not trust the hub UI. A native app gains comfort here, and a way to drop authentik, not safety.

## Native push

- Android uses Firebase Cloud Messaging (FCM). iOS uses APNs. Both need credentials that belong to the app: the Firebase project of the app, and the APNs key of the Apple developer account that signs the app.
- This is the main problem for a self-hosted product. Each user runs their own hub, but the hub cannot send to FCM or APNs without the app's credentials. The known answers:
  - A push relay that the app maker runs. The hub sends a small message to the relay, and the relay sends through FCM and APNs. Home Assistant's Companion app works like this: the app gives its hub a `push_url` and a token, and the relay limits each user to 150 messages a day. Bitwarden's self-hosted servers use a relay too.
  - The relay sees who gets a message and when. The message body can be end-to-end encrypted with a key that the app gives its hub at registration, so the relay sees no content. Our messages are already small and hold no secret.
  - Local push: while the app is open or has a live connection, the hub sends over its own stream. Home Assistant tries this first and falls back to the relay. On iOS a background app cannot keep a socket, so iOS needs the relay.
  - Android without Google: UnifiedPush (for example with ntfy) lets the hub push with no Google account and no relay. It does not exist on iOS.
- What native push gives us: delivery that does not depend on a service worker; action buttons on iOS too; a notification that the app can remove without the "flash"; a data message that wakes the app; a notification action that requires the device to be unlocked.
- A cheaper step before any app: the fix that was proposed on 2026-12-12 (remember the on/off choice on the device, register again at app start, handle `pushsubscriptionchange`, add a time limit to the switch). A second cheap step is an ntfy target in the hub, for people who already run ntfy.

## Passkeys and PRF in an app

This is the part that surprised me. Sources are listed at the end.

- A passkey belongs to a relying party ID, which is a domain. A native app or an embedded web view may use passkeys only for a domain that is linked to the app: on iOS through the Associated Domains entitlement and an `apple-app-site-association` file, on Android through an `assetlinks.json` file with the app's signing key. On iOS, a `WKWebView` can use only passkeys of the app's linked domain.
- The iOS entitlement is fixed in the signed app. An app from the store cannot be linked to each user's own hub domain. Apple's and Google's servers must also fetch these files from the public internet, so a hub on Tailscale or a home network cannot be linked at all.
- So the current passkeys, with the hub host name as relying party, cannot be used in a store app. The app needs something else. Three choices:
  1. A fixed relying party on a public domain that the project owns, for example `passkey.<project domain>`, with both link files on it. Every app install uses this relying party. The domain only serves two static files. It is never asked to sign in. The PRF works through the native APIs: iOS 18 has `ASAuthorizationPublicKeyCredentialPRFAssertionInput`, and Android has Credential Manager with the WebAuthn JSON, which can carry `prf`. Passkeys sync through iCloud Keychain or Google Password Manager. The web UI cannot use these passkeys, because they are not for the hub's domain.
  2. A key in the secure hardware of the phone, with no passkey: Secure Enclave on iOS, Android Keystore with StrongBox where it exists. The key never leaves the chip, and each use needs Face ID, a fingerprint or the device code. For the SSH unlock, the app does ECDH between this key and a public key of the hub for each target, then HKDF. That gives the same 32 bytes as PRF does today. Both platforms support P-256 ECDH in hardware (Android from API 31). No domain is needed. The key does not sync to a new phone, so the recovery code becomes the way to move to a new phone, or the owner adds the new phone as a second unlock.
  3. Keep the web UI for the unlock. The app opens the hub page in the system browser (`ASWebAuthenticationSession` or Chrome Custom Tabs), which can use the hub's passkeys like Safari and Chrome do. This gives no gain in trust or PRF.
- My recommendation is choice 2 for the unlock and for sudo approval. It removes the PRF support problem (Bitwarden, hardware keys, browser versions) and the domain problem. It changes the hub data: an unlock method `device-key` next to `prf` and `passphrase`.
- With choice 2 the app needs no passkey at all. The app does the crypto itself, and the biometric prompt of the phone guards the hardware key. A passkey is only one way to get a hardware-bound secret through a browser. An app can ask the hardware directly.

## More than one unlock

Today the hub has one unlock for all SSH keys: one method (`prf` or `passphrase`) and one passkey `credentialId` in `keys.json`, set at setup and changed only by a recovery. A second phone, or a phone and a hardware key, cannot both unlock. Sudo does not have this gap: `elevate.json` lists approvers, and authentik accepts any passkey of an approver.

Device keys fix this in a simple way, because they are public keys. The hub keeps a list of enrolled devices, each with its public key. It seals each target key once for each device, like LUKS key slots. The recovery key already works like this: the hub seals a second copy to the public half of the recovery key, without any secret.

- A new target key: the hub seals one copy to each enrolled device and one to the recovery key. No unlock is needed.
- Enroll a device: the new phone shows its public key. An existing device approves the enrollment, opens each target key and seals it for the new device. The hub must not open the keys for this alone, or the hub could add its own device. So the approval of an enrollment is an unlock like a grant, and the hub holds the open keys only for that step. Without any device, the recovery code does the same.
- Remove a device: delete its copies and its entry. A lost phone still holds its hardware key, but the key is useless without its copies. The hub cannot prove that it deleted them, so a careful owner rotates the target keys after a loss.
- A passkey with PRF or a passphrase can stay as one more slot, for the browser.
- For sudo, each device key is one more approver key in `elevate.json`. A new phone needs an update of `elevate.json` on each node, through a maintenance step or a signed list that an existing device signs.

## Sudo with an app key

With choice 2, the phone can sign the sudo approval itself:

1. At setup, the app makes a signing key in secure hardware and shows its public key and fingerprint. The node pins it in `elevate.json`, like it pins the key of authentik today.
2. The hub carries the request to the app, as today it carries it to authentik.
3. The app's own code decodes the request and shows the node, the user, the folder and the command. The owner taps Approve, and Face ID or a fingerprint unlocks the key. The app signs the exact request bytes and an expiry.
4. The helper checks the signature against the pinned key, then the same rules as now (node, user, run-as, expiry, used numbers).

What this changes:

- Sudo approval works without authentik, so it also works in `trusted-network` mode and with other IdPs. The blueprint, the sudo application and the 5632-byte URL limit go away for app users.
- The node gets proof that the secure key was used, which the authentik ticket cannot show today.
- No loop of passkey prompts, and the approval can start from the notification.
- The trust moves from authentik to the app binary. A changed app could sign anything. The app comes from the store with the project's signature, or from a build the owner makes. The hub never serves this code.
- The helper needs a second ticket type. The authentik path stays for browser users.

## SSH certificates signed on the phone

The SSH design once looked at a certificate authority (CA) and set it aside, because a CA needed its own server. The phone can be the CA. Its hardware key signs OpenSSH user certificates. The Secure Enclave and Android Keystore hold P-256 keys, and OpenSSH accepts `ecdsa-sha2-nistp256` as a CA key.

One grant:

1. The node makes a new key pair for the grant, in the grant agent. The private half never leaves the node and dies with the grant.
2. The node sends the public half, through the hub, to the app.
3. The app shows the target from its own list, the account, the node and the minutes. After Face ID, it signs a certificate: the public key of step 1, principal = the account, `valid-after` = one minute ago, `valid-before` = now plus the minutes, `source-address` = the node's addresses, and no forwarding.
4. The node loads the key and the certificate into the grant agent. The session uses it as today.

The target trusts the CA with one `authorized_keys` line, `cert-authority,principals="<account>",from="<addresses>" <CA public key>`. This needs no change to `sshd_config`. `TrustedUserCAKeys` is the other way. Each enrolled phone is one more line, so more than one device works with no key slots.

What this gives:

- The expiry is enforced by cryptography. sshd on the target refuses the certificate after `valid-before`, whatever the hub or the node does. Today the hub ends a grant by forgetting the key, and a hub that keeps the key keeps the access.
- The hub holds no SSH key at all. `keys.json`, the wrap keys and the PRF unlock go away for these targets. A compromised hub can carry requests and drop them, but it cannot sign a certificate or widen one, because the app shows what it signs.
- The target checks the scope too: account, source addresses, time.
- The hub host itself (`local`) loses its exception, because the open key lives on the node, not in the hub's memory.

What stays or gets worse:

- An open SSH connection keeps working after the certificate expires. sshd checks the certificate only at login. This is the same as today.
- An early Revoke cannot stop the certificate on the target. The node still destroys the private key of the grant, so the certificate is useless without it, as long as the node is honest. A root user on the node during the grant can copy the private key and use it until `valid-before`, from the node's addresses only. Today that root user can use the agent socket only while the grant lives. A key revocation list (`RevokedKeys`) on each target closes this, but it is more infrastructure. Shorter certificates are the cheaper answer.
- The target's clock must be right, within the minute of `valid-after`.
- Dropbear does not accept certificates, so those targets keep the current key mode. Windows OpenSSH accepts them.
- A lost phone means its CA line must be removed from each target. A lost CA key with no other enrolled device means a new line on each target, which today's provisioner key can do.
- A compromised app or phone can sign anything for the targets that trust it. The biometric prompt for each signature limits this to the owner's taps.

More than one phone:

- Each device has its own CA key, because a hardware key cannot be copied. OpenSSH certificates cannot chain, so a phone cannot get a certificate from a root key. Each target needs one `cert-authority` line for each device.
- Add or remove a device: one approval on an existing device, then the hub runs the provisioner on every target to rewrite the lines. The work grows with the number of targets, and an offline target keeps the old lines until it is reachable.
- The certificate's key id names the device, so the sshd log on the target shows which phone signed each login.
- A stolen phone is weaker than it sounds: it still needs the owner's biometrics, and its certificates work only from the nodes' addresses.
- For sudo, the nodes can take a signed device list. An existing device signs the new list with a version number, and each node checks it against the keys it already pins. Then a new phone reaches every node without a maintenance step. Targets are arbitrary machines, so the same trick does not fit SSH without a script on each target (`AuthorizedKeysCommand`).
- No machine needs to be online at enrollment. For SSH, nodes hold no trust at all: they only make the key pair of a grant. The targets hold the CA lines. The hub keeps a list of targets that still need the new lines, like `pendingRewrap` today, and runs the provisioner when a target is reachable. For sudo, the hub keeps the latest signed device list and sends it with each ticket. The node checks the list, keeps the highest version, then checks the ticket. A node that was offline catches up at its next request.
- The gap: a compromised hub can hold back a newer list, so a node keeps trusting a removed phone until a list reaches it. Using that still needs the lost phone and the owner's biometrics. A new node pins the current list at install, and the operator confirms its fingerprint on a phone, like the authentik key today.

The provisioner key can work the same way: a certificate with `force-command` set to the provisioner script.

## Alongside the current model

Every part can run next to what exists today, so nothing must move at once.

- SSH: each target gets a mode, `key` (today) or `cert`. A grant on a `key` target works as now. A grant on a `cert` target asks the app for a certificate. During a move, a target can hold both lines. Going back means removing the CA line. Dropbear targets stay on `key`.
- Unlock: `keys.json` moves from one method to a list of slots, the sops shape. The passkey with PRF or the passphrase becomes one slot, and each phone is another. The browser keeps working for `key` targets with its slot. The file needs a format version and a migration that keeps the current method as the first slot.
- Sudo: `elevate.json` pins the authentik key and the device keys side by side. The helper accepts either ticket type. Browser users keep authentik, app users skip it, and a hub without authentik can use the app alone.
- Push: Web Push stays for browsers. The app registers as one more kind of device in `PushService`, with a relay or local transport.
- A `cert` target needs the app, because a browser has no hardware key that can sign an SSH certificate.

## Trust model: bundled code against code from the hub

- An app that loads the UI from the hub (`server.url` in Capacitor) gains nothing. Worse, it gives the hub's pages access to the native plugins, including the secure key. This must not happen.
- An app that bundles its code runs code that was fixed when the app was built. A changed hub can still send false data: a false target name, a false request, a false salt. So the app must check what it can on its own:
  - Sudo: the request is the helper's own bytes. The app shows what it signs, and the node rejects a ticket for another request.
  - SSH: the app keeps its own list of targets and their public keys (trust on first use at setup). It refuses an unlock for a target it does not know, and it shows the target from its own list. The hub still holds the open key during the grant. Only a different design fixes that: for example, an SSH certificate authority whose key lives on the phone, which signs a short certificate for each grant. Dropbear targets do not accept certificates, so that would be an extra mode, not a replacement.
- Live updates of the bundled code (Capgo, Appflow) must stay off. They would bring back a server that can change the code.
- App Attest and Play Integrity are not needed. They protect a server from fake apps. Here the risk is the other way round.

## Bundle the whole UI, or only the approver

The UI changes almost daily, and the hub has update buttons for every machine. A store app updates on the store's schedule, and Apple reviews each update. So a full bundled UI brings version skew between the app and the hub, and the API needs a compatibility window.

Two shapes:

- Full app: bundle the whole SvelteKit build. It is already a static SPA, so Capacitor can load it as is. The app calls the hub across origins. The cookie does not work there, so the app needs bearer tokens: an OIDC login with PKCE in the system browser, as the CLI does. The `proxy-jwt` mode does not fit, because the outpost expects its own cookie. `trusted-network` works as is. The hub needs CORS for the app's origin (`capacitor://localhost` on iOS, `https://localhost` on Android).
- Approver app (my recommendation for a first version): the app bundles only the parts that need trust or native features. These are notifications, the Access requests list, the SSH approve sheet and the sudo approval. Their Svelte components can be shared with `web/`. A Dashboard button opens the hub's own UI in the system browser, with its cookie and its passkeys. These parts change rarely, so version skew is small. The hub API for them gets a version number.

## Frameworks

|                           | Capacitor                                               | Tauri 2 (mobile)                                 | React Native or Flutter | Swift and Kotlin apps |
| ------------------------- | ------------------------------------------------------- | ------------------------------------------------ | ----------------------- | --------------------- |
| Reuses the Svelte UI      | Yes, the static build as it is                          | Yes                                              | No, new UI              | No, new UI            |
| Language for native parts | Swift and Kotlin plugins, TypeScript                    | Rust, plus Swift and Kotlin for mobile plugins   | JavaScript or Dart      | Swift and Kotlin      |
| Push                      | Official `@capacitor/push-notifications` (FCM and APNs) | Community plugins only                           | Mature                  | Full                  |
| Passkeys and secure keys  | Community plugins, or a small own plugin                | Own plugin                                       | Libraries exist         | Full, first-hand APIs |
| Maturity on mobile        | High. Version 8 came on 2025-12-08                      | Mobile stable since late 2024, smaller ecosystem | High                    | Highest               |
| Fits the team             | Bun and TypeScript only, plus two small plugins         | Adds Rust                                        | Adds a second UI stack  | Two code bases        |

Capacitor fits best. The web UI is already a static SPA, the team writes TypeScript, and the push plugin is official. The secure-key part is small enough to write as an own Capacitor plugin (about 200 lines of Swift and 200 of Kotlin), so the project does not depend on a third-party plugin for its most sensitive code. Tauri's strength is the desktop, which the browser already covers. Its mobile push plugins are community work.

## Costs

- Apple Developer Program: 99 USD a year. Needed for the App Store, TestFlight and APNs. Apple reviews each release. A tool that runs commands as root on your servers should pass review, but expect questions about the login and a demo hub for the reviewer.
- Google Play: 25 USD once, plus Google's rules for new personal accounts (a closed test with testers for some days before the first release). An APK on GitHub releases, F-Droid or Obtainium also works on Android, with no store.
- A push relay: a small always-on service, with its own uptime, abuse limits and privacy notes. It could run on a serverless platform. Without a relay, iOS has no background push for self-hosted hubs.
- A domain, only if passkey choice 1 is used.
- Release work: a second release train with signing keys, store listings, screenshots and review waits. The CI needs macOS runners for iOS builds.
- Self-hosted users who do not want the project's store app or relay: on Android they can build the APK with their own Firebase project or use UnifiedPush. On iOS they need their own Apple account and must build and sign the app themselves, and run their own relay or use local push only.
- Version skew between app and hub, smaller with the approver app.

## Suggested order

Each phase ships on its own and is useful without the next one.

1. Fix Web Push in the web UI. This is needed in any case, because the browser stays.
2. More than one unlock, browser only. This is useful now: a phone passkey and a hardware key, or a passkey and a passphrase. The shape:
   - The hub makes one X25519 vault key. Each target key is sealed to the public half of the vault key, so a new target needs no unlock. The recovery key already works this way.
   - Each slot (a passkey with PRF, or a passphrase) holds its own wrapped copy of the vault's private half.
   - Add a slot: unlock an existing slot, then wrap the vault key for the new slot. This is one step, with no work for each target.
   - Remove a slot: delete its copy. To rotate the vault key after a loss, unlock once and reseal every target key.
   - A grant unlocks one slot, opens the vault key, then opens the target key.
   - `keys.json` gets a format version. The migration needs one unlock, because today's keys are sealed straight to the method. Until that unlock, the hub keeps the old format.
   - A phone's device key is later one more slot type, so phase 4 adds no new key model.
3. A second sudo ticket type in the helper, signed by a pinned device key, with the signed device list. It can be built and tested with a software key before any app exists.
4. Android-first Capacitor approver app, delivered as an APK on GitHub releases: a device-key slot, the sudo ticket of phase 3, FCM through a small relay and local push over the hub stream.
5. SSH certificate mode for OpenSSH targets, next to the key mode.
6. If it works well, add iOS: Apple account, APNs on the relay, TestFlight.

## Open questions

- Who runs the push relay, and is a per-user daily limit like Home Assistant's acceptable?
- Is a passkey that syncs (choice 1) worth a project domain, or is a device-bound key with the recovery code enough?
- Does a sudo approval signed by the app replace authentik for the owner's own use, or is it an extra for hubs without authentik?
- Is the approver app enough, or does the owner want the whole UI in the app?
- Do SSH certificates signed on the phone replace the hub-held keys for OpenSSH targets, with the key mode kept for Dropbear?

## Sources

These were read on 2026-12-12. The claims about Bitwarden's relay, Android Keystore ECDH from API 31, and Play's closed-test rule are from memory and were not checked.

- [passkeys.dev: iOS reference](https://passkeys.dev/docs/reference/ios): passkeys in a `WKWebView` are limited to the app's linked domain.
- [Android: Authenticate users with WebView](https://developer.android.com/identity/sign-in/credential-manager-webview): WebView passkeys need androidx.webkit 1.12 or newer and Digital Asset Links.
- [Corbado: native app passkeys](https://www.corbado.com/blog/native-app-passkeys): the association files must be reachable by Apple's and Google's servers.
- [Apple: ASAuthorizationPublicKeyCredentialPRFAssertionInput](https://developer.apple.com/tutorials/data/documentation/authenticationservices/asauthorizationpublickeycredentialprfassertioninput-swift.struct.md): the native PRF API on iOS.
- [Home Assistant: push notifications for apps](https://developers.home-assistant.io/docs/api/native-app-integration/notifications): `push_url` relay, 150 messages a day, local push first.
- [UnifiedPush on F-Droid](https://f-droid.org/2022/12/18/unifiedpush.html): push on Android without Google.
- [Ionic: Announcing Capacitor 8](https://ionic.io/blog/announcing-capacitor-8).
- [tauri-plugin-remote-push](https://docs.rs/crate/tauri-plugin-remote-push/latest): an example of Tauri's community push plugins.
