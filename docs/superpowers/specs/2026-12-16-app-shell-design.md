# The Android app as a shell for the web UI

Status: approved by the owner on 2026-12-17 ("Looks good"), including item 3 of the settled list. Nothing is built. It changes the
[Android approver app](2026-12-15-android-approver-app-design.md) (phase 4, PR 217) and follows the
[app shell idea](../ideas/2026-12-16-app-shell.md).

## Intent

The app becomes a shell around the hub's web UI. The web UI owns every screen and all navigation. The app adds only what
a web page cannot do: the phone's key, native notifications, and the login. The web UI knows when it runs in the shell
and then shows the app-only controls.

The first Dashboard tab (task 18 of phase 4) showed three problems that this spec fixes:

- **Two logins.** The app logged in with the CLI client, and the web view logged in again with the web client. The two
  refreshed one authentik login, raced, and authentik revoked it.
- **Passkeys fail in the web view.** A plain Android `WebView` has no WebAuthn. It can have it only for sites that
  publish an `assetlinks.json` naming the app, and the hub cannot publish one for the login site.
- **Two bottom bars.** The web UI's bar sat on top of the app's tab bar.

## Settled with the owner (2026-12-16)

1. The app is a shell for the web UI, and the web UI owns all navigation. The app has no tab bar.
2. **The hub owns the session** (Arcane's pattern). The app logs in through the hub, gets the hub's own session, and
   puts it into the web view's cookies. One login. The app no longer uses the CLI client.
   The hub stores no session: the app keeps the provider's refresh token and renews through the hub (decision 2).
3. Every passkey step runs in a Chrome tab (a Custom Tab) and returns to the app. No passkey runs in the web view, so no
   `assetlinks.json` is needed on any site. The web view WebAuthn code and the hub's `assetlinks.json` route from PR 217
   come out again.
4. Screens are not rebuilt natively (Arcane's apps are fully native; this app is not).

## Goals and anti-goals

- One login on the phone, for the web view and the app's own calls alike.
- Works with any OIDC provider that issues refresh tokens, and with trusted-network mode.
- Each screen is built once, in the web UI.
- Consent stays native: an approval is signed by the phone's key only after a native prompt that the app draws from
  data it decoded itself. A web page can ask for an approval; it can never give one.
- Anti-goal: secrets through app links. A link like `io.github.kbirger.clauderc:/...` can be caught by any app, so
  only values that are useless alone travel on one.
- Anti-goal: new redirect addresses at the identity provider. The login returns to the hub's existing callback.

## Approaches (login)

- **Hub owns the session (picked).** See decision 1.
- **Hand off with a one-time code.** The app keeps its CLI login and trades it for a web cookie. Dropped: two sessions,
  refreshed apart.
- **Log in inside the web view.** Dropped: every login site would have to publish `assetlinks.json` for passkeys.

## Decisions

### 1. App login through the hub

```mermaid
sequenceDiagram
  autonumber
  participant P as App
  participant T as Chrome tab
  participant H as Hub
  participant A as Identity provider
  P->>P: Make verifier V and challenge C = SHA-256(V)
  P->>T: Open /auth/app/start?challenge=C
  T->>H: GET /auth/app/start?challenge=C
  H-->>T: 302 to the provider (hub state, hub PKCE), C kept in the state cookie
  T->>A: Log in (passkeys work: real Chrome)
  A-->>T: 302 to the hub's own /auth/callback
  T->>H: GET /auth/callback?code=...
  H->>A: Exchange the code (hub's client)
  H->>H: allowed_users, role; seal ticket T = encrypt(session, refresh token, C, end time 60 s)
  H-->>T: 302 to io.github.kbirger.clauderc:/login?ticket=T
  T-->>P: App link with T
  P->>H: POST /auth/app/redeem {ticket T, verifier V, phone public key K}
  H->>H: open T, SHA-256(V) == C, not past its end time
  H-->>P: Hub session and refresh token
```

- The login uses the hub's existing web client and its existing callback, so the provider needs no new redirect address.
  (The CLI client's app redirect that was added by hand on 2026-12-15 can be removed.)
- The ticket on the app link is useless without the verifier, which never leaves the app. This is the same idea as
  PKCE, between the app and the hub.
- The hub keeps nothing between the steps. The ticket is sealed (AES-GCM, with a key derived from the session secret),
  so whoever catches the link can neither read it nor use it. It needs no "used once" list: a second redeem needs the
  verifier too, and gives the same app nothing new.
- Redeem returns the hub session (as the finished cookie: name, value in the exact signed form the hub writes, and
  whether it is `Secure`) and the refresh token (decision 2).
- `/auth/app/start` refuses a challenge that is not 43 base64url characters. The callback tells an app login from a
  browser login by the state cookie, so a browser login is unchanged.
- In trusted-network mode there is no login. `/cli/config` already says `trusted-network`, and the app skips this step.
- `proxy-jwt` mode (the authentik proxy outpost in front of the hub) is not supported by the app: the outpost would ask
  for a login inside the web view. The app says so on its setup screen. (My call; could change later.)

### 2. The app's login: a short hub session and a refresh token (owner, 2026-12-16)

The hub stores no session. The app holds two things:

- **A hub session**: the same signed value as the browser's session cookie (user, role, end time, signed with the hub's
  session secret), with the same lifetime (`session_ttl_hours`, 12 hours by default).
- **The identity provider's refresh token** for that login. For an app login (and only then) the hub asks for the
  `offline_access` scope, and redeem returns the refresh token with the session. The hub keeps no copy.

```mermaid
sequenceDiagram
  autonumber
  participant P as App
  participant H as Hub
  participant A as Identity provider
  P->>H: POST /auth/app/renew {refresh token}
  H->>A: Refresh grant (hub's client id and secret)
  A-->>H: New ID token, new refresh token
  H->>H: allowed_users, role from the new ID token
  H-->>P: New hub session, new refresh token
```

- The app renews when the session is near its end, or after a 401, before it retries. The app cannot renew at the
  provider by itself, because the web client's secret stays on the hub.
- authentik replaces the refresh token on every use and ends the whole login if an old one comes back. The app keeps
  one holder for it (the one `Session` per hub of PR 217) and renews one call at a time, so no two renewals race.
- The provider stays the authority. Disabling the user, or ending that login at the provider, stops the phone at its next
  renewal. A role change reaches the phone at the next renewal, within 12 hours.
- A lost phone: end its login at the provider, and remove it from the vault and the sudo devices as today. The hub has
  no list of phone logins of its own.
- The refresh token is stored like today's tokens (`KeystoreSecureStore`). It never goes into the web view.
- **Tied to a phone key, with no state.** At redeem the app sends the public half of a new Keystore key (P-256, no user
  check, not the approval key). The hub writes its thumbprint into the session it signs. Renew and every call of the app
  carry a short proof signed with that key (method, path, time, random id; checked like `Hub-Proof`, 30 s window). A
  copied session or refresh token is useless without the phone's key. Renew keeps the same key.
- The hub accepts its own session as `Authorization: Bearer <session>` on `/cli/api`, next to the CLI's ID token, only
  with a valid proof and only for a session that carries a key thumbprint. A browser session cookie (no key) is never
  accepted as a bearer, so a leaked browser cookie gains nothing new. The app's own calls (push endpoint, request polls,
  approve, deny) use this.
- **A lost answer to a renewal.** If authentik has already replaced the refresh token but the answer never reaches the
  phone, the app still holds the old token, and its next renewal ends the login. The app then shows "Log in again", and
  the login usually finishes without typing, because the Chrome tab still has the authentik session. Accepted, to keep
  the hub free of state; the app retries a renewal only after a failure before the hub answered.
- Setup: the provider of the web client must allow refresh tokens (in authentik, the `offline_access` scope mapping on
  the web provider). This is the only change on the provider side; the hub's setup docs and `claude-rc` setup checks
  must say so.

### 3. The web view's cookie

- The app sets the cookie that redeem and renew return with `CookieManager.setCookie`, for the hub's address only,
  `HttpOnly`, `SameSite=Lax`, and `Secure` when the hub sets it (an https hub; a plain http hub on a trusted network
  does not), before it loads the page, and again after each renewal. No extra route. The web view's own requests carry
  no proof, so the cookie works only as a cookie (on `/api`), never as a bearer.
- When a page call gets a 401, the web UI asks the shell through the bridge (`webSession`, decision 5). The app renews
  and sets the cookie, and the page retries. If the renewal fails, the app shows its native "Log in again" screen. The
  hook is `signInAgain()` in `web/src/lib/shared/http.ts`, which today starts a browser login. The live streams
  (`web/src/lib/realtime/stream.ts`) cannot see a 401, so the shell also renews ahead of the end time, and the web UI
  restarts its streams after `webSession` answers.
- Logging out in the web UI inside the shell goes through the bridge: the app drops its tokens and clears the cookie.

### 4. Navigation

- The app is one full-screen web view of the hub. The app's Requests, Dashboard and This phone tabs go away.
- A notification tap opens the web view at `/access` with the request (`?grant=<id>` for SSH, the sudo request id for
  sudo), the same target as web push today.
- Back goes through the web view's history; the app closes when the history is empty.
- Links to other sites open in a Chrome tab, as today (`staysInDashboard`).
- Native screens that stay: first run (hub address, log in), "Can't reach the hub" with Retry, "Log in again", the
  crash report, and the system's own biometric prompt.

### 5. The bridge

- `WebViewCompat.addWebMessageListener` with the hub's origin as the only allowed origin. Pages of any other origin get
  no bridge, even inside the web view.
- The web UI looks for the bridge object, not at the user agent. With no bridge it behaves exactly as in a browser.
- Messages, all requests from the page, answered by the app:

| Message | What the app does |
|---|---|
| `hello` | Answers with the bridge version and what the phone can do (key present, push on, Android version) |
| `approve {kind, id}` | `kind` is `ssh`, `sudo` or `device-change` (phase 3). Loads the request from the hub itself, decodes it natively, shows the native approval prompt, signs with the Keystore key after the biometric, sends it to the hub. Answers `done`, `denied` or `failed` |
| `deny {kind, id}` | Sends the deny, no prompt |
| `phone` | The phone's status: joined vault slot, sudo signer, key in StrongBox or TEE |
| `join` / `leave` | Starts the existing join or leave flow of phase 4 (the native parts) |
| `push {on}` | Turns UnifiedPush on or off |
| `webSession` | Renews the hub session, sets the cookie (decision 3) and answers when it is set |
| `logout` | Drops the app's tokens, clears the cookie and shows the first-run screen |
| `browserStep {url}` | Opens a hub page in a Chrome tab (decision 6) and answers when it returns |

- The bridge never returns a secret or a signature to the page. `approve` signs over data that the app fetched and
  decoded itself, so a changed page can make the prompt appear but cannot change what it shows or approve on its own.

### 6. Passkey steps in a Chrome tab

- In the shell, SSH approvals use the phone's key, not a passkey. Passkeys are needed only for rarer steps: confirming a
  new phone, adding or removing unlock methods, and authentik's own sudo step. In the shell the web UI routes each of
  them through `browserStep`. A step done with the vault passphrase needs no passkey and stays in the web view.
- The page in the Chrome tab needs a login there, because Chrome's cookies are not the web view's. The app asks
  `POST /cli/api/browser-step {path}` (with its hub session) for a short link (signed, 60 s, bound to that user and
  to that path).
  The hub swaps it for a normal browser session of 15 minutes (not limited to the path: the step pages call many API
  routes) and an `app_step` cookie that marks the tab as a step, then opens the path.
- The page does the whole step itself. The vault's secret (PRF output) goes from the page to the hub, never to the app.
  At the end the page returns to `io.github.kbirger.clauderc:/step?id=<step>&result=done|failed|cancelled`, which is
  useless to anyone else.
- authentik's own steps (its login, its sudo flow) open as plain Chrome tabs on authentik's site. The sudo flow ends at
  the hub's `/sudo/callback`, which today redirects to Access requests in the same tab, so in Chrome. For a flow that the
  shell started, the callback ends instead at `io.github.kbirger.clauderc:/step?id=<step>&result=...` (the result code
  only), and the app reloads Access requests in the web view.

### 7. Background work stays native

Push, the notification and its Deny action, and the request poll after a notification run without the web view, with
the hub session and its renewal (decision 2). Approve from a notification opens the web view at the request's page, which calls
`approve` (one path for approvals).

## Hub and web UI changes

- Hub: `/auth/app/start`, the app branch of `/auth/callback` (with `offline_access`), `/auth/app/redeem`,
  `/auth/app/renew`; sealed login tickets and signed browser-step links, with no store; the hub session
  accepted as a bearer on `/cli/api`; `/cli/api/browser-step` and its swap route. Remove the `assetlinks.json` route.
  Setup docs and checks: refresh tokens on the web provider.
- Web UI: bridge detection; in the shell, `Settings > Phone app` (today a QR code to install the app) becomes the This
  phone page, fed by the bridge; push from the bridge, approve with this
  phone on SSH and sudo requests, passkey steps through `browserStep`, 401 handling through `webSession`. In a browser
  nothing changes.
- App: drop the CLI client login, the tab bar and the native Requests, Dashboard and This phone screens; add the login of
  decision 1, the renewal of decision 2, the cookie, the bridge, the Chrome-tab steps; remove the web view WebAuthn code.
  The phase 4 key, join, push and decoder code stays.

## Security notes

- The web view now loads hub code next to an app that holds keys. This reverses an anti-goal of the phase 4 spec. It is
  acceptable because the bridge carries requests only, every approval shows a native prompt over natively decoded data,
  and the bridge is limited to the hub's origin.
- App links carry only a login ticket (needs the verifier), or a step id and result.
- The refresh token is the long-lived secret. It stays in the Keystore-guarded store, never in the web view, and a copy
  is useless without the phone key's proof. authentik also ends the login if an old copy comes back.
- The hub session as a bearer widens `/cli/api` beyond the CLI's ID token. It is limited to sessions with a phone key
  and a valid proof.

## Tests

- Hub: start/callback/redeem (wrong verifier, late or changed ticket, bad challenge, refused user); renew (refused
  user, provider refuses, role change applied, wrong or missing proof); the hub session as a bearer (no proof, browser
  cookie without a key, replayed proof); browser-step (path limit, expiry, wrong user);
  trusted-network skips the login; browser login unchanged.
- Web UI: shell detection, app-only controls hidden in a browser, 401 through the bridge.
- App: the login state machine and redeem with a mock hub; the bridge's origin rule and message parsing; approve shows
  natively decoded data. Hand test on the owner's phone.

## Order

Sudo approval with the phone (`approve` with kind `sudo` or `device-change`) needs phase 3 on the hub; today `/cli/config`
answers `sudoDevices: false`. Until phase 3 is merged and deployed, the shell sends sudo approvals to authentik in a
Chrome tab (decision 6). Everything else in this spec needs only `main` and PR 217.

## Non-goals

- iOS (phase 6). The same design should carry over to `WKWebView` with `WKScriptMessageHandler`.
- `proxy-jwt` mode in the app.
- Offline use.

## Open questions

- Should the CLI also move to hub-owned sessions later, so that authentik needs one client only?
- Should the app's hub session use a shorter lifetime than the browser's 12 hours, since it renews by itself?

## Builder check

A first pass against `main` and PR 217 (2026-12-16): the hub's browser login keeps its state and PKCE verifier in a
state cookie (`OidcLoginFlow`, `/auth/login`, `/auth/callback`), so the app branch fits there; `/cli/api` checks bearer
ID tokens in `cliBearerAuth`, which gets a second accepted kind; the web push target for both SSH and sudo is `/access`;
`Settings > Phone app` exists from phase 4 task 6. Against the phase 3 branch (`claude/project-thread-c64ds0`, 2026-12-17): the Access requests rows show "Approve on
your phone" as plain text for device-only sudo requests and for device changes; in the shell they become Approve buttons
that call `approve` with kind `sudo` or `device-change`. The authentik "Open" link of a sudo request goes to a Chrome
tab, and its callback needs the app return above (decision 6). `Settings > Sudo devices` lists signers; in the shell it
marks this phone. The routes the app signs for (`/sudo/requests/:id/device-ticket`,
`/sudo/devices/changes/:id/device-ticket`) are unchanged by this spec.
