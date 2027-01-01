# Android app

The Claude RC app approves SSH access and sudo commands from an Android phone, with keys that never leave the phone. It shows the hub's web UI full screen and adds what a browser cannot do: the phone's own keys, its screen lock and its notifications. The design is in `docs/superpowers/specs/2026-12-15-android-approver-app-design.md` and `docs/superpowers/specs/2026-12-16-app-shell-design.md`.

The app needs Android 11 or newer. It works with one hub.

## Install

Each release has the app as `claude-rc-app.apk`, signed with the project's release key, and its SHA-256 in `SHA256SUMS`.

1. On the phone, open the latest release on GitHub and download `claude-rc-app.apk`.
2. Optional: compare its SHA-256 with the line in `SHA256SUMS`.
3. Open the file and allow the install from your browser when Android asks.

To get updates, add the repository's address to [Obtainium](https://github.com/ImranR98/Obtainium). It reads the GitHub releases and offers each new APK. An update installs over the app and keeps its keys and its login. A build signed with another key, such as a test build, cannot install over it: uninstall the app first, and set it up again.

## Set up

Before you start, the hub's login provider must allow the scope `offline_access` and the grant type "Refresh Token". `claude-rc-launcher authentik setup` adds both. For another provider, read [Phone app login](authentication.md#phone-app-login). The app logs in through the hub, so the provider needs no redirect for it.

1. On the web, open Settings, then Phone app. The page shows the hub's address, also as a QR code.
2. In the app, type that address. The app warns before it uses an `http://` address.
3. The app opens the login in a browser tab. Log in as usual. The tab returns to the app, and the app shows the web UI.
4. Open Settings, then This phone. Press Join. The app makes its keys and shows a code.
5. On the web, in a browser, open SSH access, then Unlock methods, and confirm the phone with the same code. From now on the phone approves SSH access with its own key. Read [SSH delegation](ssh-delegation.md).
6. Turn on Notifications for requests on This phone. The app gets its messages through Google's push service, with no Google account and no app of its own. Press Send a test notification to check that they arrive. If nothing shows, turn the switch off and on again.

## Approve sudo with the phone

The phone can also be a device signer for sudo commands. Read [Sudo approval](sudo-approval.md).

1. Join first (above): the join makes the phone's key.
2. On This phone, press "Approve sudo with this phone". The app sends its public key to the hub and checks the fingerprint that the hub answers.
3. The add needs one approval:
   - When a node has authentik, press Approve with authentik. The authentik page opens in a Chrome tab and shows the fingerprint. Check it, approve with your passkey, and the tab returns to the app.
   - Otherwise, approve the add on Access requests with a phone that already approves sudo.
   - Or pin the phone's key when you install a node. Read [The first device](sudo-approval.md#the-first-device).
4. Once a node takes the add, This phone says that the phone approves sudo commands too.
5. A node that gets sudo devices later misses the phone. This phone then names it, with a button "Add to <nodes>", and the hub also asks by itself with a push. Approve that add with authentik or another phone that the node trusts. Read [A node that misses a device](sudo-approval.md#a-node-that-misses-a-device).

## Approve a request

A request shows as a notification with Approve and Deny.

- Deny works at once, with the app closed.
- Approve opens the request in the app. The app shows its own prompt with what it signs: the target and the minutes for SSH, or the node, the user, the run-as user and the command for sudo. Then it asks for the screen lock: a fingerprint, the face or the device PIN.

Access requests in the app has the same Approve with this phone button. A request that the phone cannot sign, such as sudo before the phone is a sudo device, shows Approve with authentik, which opens the authentik page in a Chrome tab.

When you add an SSH target in the app, its Test step works the same way: the app shows the target, its address and the node, and asks for the screen lock. You can also type the passphrase.

Passkeys do not work inside the app. A step that needs one opens in a Chrome tab, logged in for that step.

## What the app trusts

- The app talks only to the hub that it was set up for. Its bridge to the phone's keys answers only that hub's own pages.
- For sudo, the app shows the request that it decoded itself, not the text of the hub. It refuses to sign a request that it cannot decode, and it never approves the add of its own key. For SSH, it shows the grant that it read from the hub's API.
- The nodes do not trust the app more than any device: a node takes a sudo approval only from a key that is pinned in its own `elevate.json`. SSH trust does not change: the phone is one more unlock method of the hub's vault.

Read [Phone app](security.md#phone-app) for the security rules and their limits.

## Remove a phone

- To leave the vault, press Leave on This phone, or remove the phone under SSH access, Unlock methods.
- To stop its sudo approvals, press Remove on its card on Sudo devices, and approve the removal.
- To log the app out, press Log out of the app on This phone.

For a lost phone, do the first two from a browser. If the hub may be compromised, also remove the phone on each node by hand. Read [A lost phone](sudo-approval.md#a-lost-phone).
