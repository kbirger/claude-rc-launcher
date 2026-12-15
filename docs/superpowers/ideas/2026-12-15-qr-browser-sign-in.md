# QR browser sign-in from the phone app: ideas

Date: 2026-12-15. Status: idea only. Nothing is built. This is not a spec.

## Why

Some apps let a phone sign in a browser by scanning a QR code. WhatsApp Web, Discord and Podcast Addict work this way. The browser is not logged in. It shows a QR code, the logged-in phone app scans it, and the browser is then logged in to the same account. The browser never sees a password.

The [Android approver app](../specs/2026-12-15-android-approver-app-design.md) (phase 4) will be logged in to the hub and will hold an owner device key. It could sign in a desktop browser the same way. This helps on a shared or new computer, where a full OIDC login is slow, or where the owner does not want to type a password.

## The usual flow

This comes from how such apps are generally built. Nobody checked Podcast Addict's own code.

1. **The browser opens an anonymous pairing.** The login page asks the hub for a pairing. The hub makes a random, short-lived, single-use ID and keeps it as pending. The page shows it as a QR code and waits for the result, on an SSE stream or by polling.
2. **The phone claims it.** The QR code holds a deep link that the app handles, for example `io.github.kbirger.clauderc://pair?hub=<origin>&id=<id>`. The app asks the hub about the pairing and shows a confirmation screen. If the owner confirms, the app approves the pairing with its own credentials.
3. **The hub links them.** The hub marks the pairing as approved and gives the waiting browser a session cookie for the phone's user. The pairing ID can never be used again.

## How it fits this project

- The phone approves with its owner device key from phase 3, after a biometric check or the PIN, like a sudo ticket. The signed message names the pairing ID, the hub origin and a short expiry. The hub checks the signature against the registered device keys and maps the key to its user.
- The phase 3 trust model has two layers: login uses any OIDC provider, and approvals use the owner's device keys. This idea is an extra login path. It does not replace OIDC. The phone itself got its device key through an OIDC login, so the trust still starts there.
- It crosses the two layers on purpose. A device key now also grants a browser login, not only a sudo or SSH approval. The spec must say this, because the Android spec lists "a new source of trust" as an anti-goal. One reading: the login is still rooted in OIDC, and the phone only carries it to the browser.
- The hub issues the session, as it does after an OIDC login. The hub is trusted for login in every mode, so this adds no new trust in the hub.
- In `trusted-network` mode no login exists, so the feature does not apply.

## Phishing and other risks

The weak spot of every QR login is a relay. A phishing page shows the owner a QR code that it got from the real hub, and the owner signs in the attacker's browser. These steps make that harder:

- **A confirmation screen that names the browser.** The app shows what the hub saw of the waiting browser: its IP address, a rough location if the hub can tell, the browser and system from the user agent, and the time the pairing started. The owner can see "Chrome on Windows, from an address that is not mine".
- **A short code on both screens.** The browser page and the app both show a short code made from the pairing, for example four digits or two words. The owner checks that they match. A relay page can copy it, so this mostly catches a mistake, not an attacker.
- **The hub origin must match.** The app refuses a QR code whose hub is not the hub it is set up for. It talks to its own stored hub address, not to a host from the QR code.
- **Short life.** A pairing lives about 60 seconds and is used once. The browser gets a new QR code after that.
- **Limits.** The hub limits how many pending pairings one address can open, and the pairing route needs no other privilege.
- **Notice.** The hub records each QR sign-in with the device name, and sends a notification to the owner's other devices.

## Open questions

- Does the browser get the full role of the user, or a reduced role or a shorter session than an OIDC login gives?
- Can a hub with no OIDC provider at all use the phone as its only login? The phone's own setup needs a login today, so this would need another first step, for example a one-time code from the hub's console.
- Does the QR sign-in need the full device key with a biometric check each time, or is a lighter app-level confirmation enough for a login?
- Where does the QR code show: on the hub's login page only, or also in Settings to add a second browser while logged in?
- Is there a similar flow in the other direction, so that a logged-in browser sets up a new phone? The Android spec already shows the hub address as a QR code on the Phone app card, which is close.

## Before building

1. Phase 3 (device-signed sudo) and phase 4 (the Android app) must merge first.
2. Write a spec in `docs/superpowers/specs` and a plan in `docs/superpowers/plans`, as for the other features. Read [Authentication and authorization architecture](../../auth-architecture.md) for how the hub sessions work today.
