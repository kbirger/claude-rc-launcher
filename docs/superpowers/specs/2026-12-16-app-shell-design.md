# The Android app as a shell for the web UI

Status: draft for the owner's review, 2026-12-16. Nothing is built. It changes the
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
   puts it into the web view's cookies. One login, refreshed by the hub. The app no longer uses the CLI client.
3. Every passkey step runs in a Chrome tab (a Custom Tab) and returns to the app. No passkey runs in the web view, so no
   `assetlinks.json` is needed on any site. The web view WebAuthn code and the hub's `assetlinks.json` route from PR 217
   come out again.
4. Screens are not rebuilt natively (Arcane's apps are fully native; this app is not).

## Goals and anti-goals

- One login on the phone, for the web view and the app's own calls alike.
- Works with any OIDC provider with no change to it, and with trusted-network mode.
- Each screen is built once, in the web UI.
- Consent stays native: an approval is signed by the phone's key only after a native prompt that the app draws from
  data it decoded itself. A web page can ask for an approval; it can never give one.
- Anti-goal: secrets through app links. A link like `io.github.kbirger.clauderc:/...` can be caught by any app, so
  only values that are useless alone travel on one.
- Anti-goal: a change to the identity provider's settings. The login returns to the hub's existing callback.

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
  H->>H: allowed_users, role; store a login ticket T for C, 60 s, one use
  H-->>T: 302 to io.github.kbirger.clauderc:/login?ticket=T
  T-->>P: App link with T
  P->>H: POST /auth/app/redeem {ticket T, verifier V, key}
  H->>H: SHA-256(V) == C, ticket unused and fresh
  H-->>P: App session
```

- The login uses the hub's existing web client and its existing callback, so the provider needs no new redirect address.
  (The CLI client's app redirect that was added by hand on 2026-12-15 can be removed.)
- The ticket on the app link is useless without the verifier, which never leaves the app. This is the same idea as
  PKCE, between the app and the hub.
- `/auth/app/start` refuses a challenge that is not 43 base64url characters. The callback tells an app login from a
  browser login by the state cookie, so a browser login is unchanged.
- In trusted-network mode there is no login. `/cli/config` already says `trusted-network`, and the app skips this step.
- `proxy-jwt` mode (the authentik proxy outpost in front of the hub) is not supported by the app: the outpost would ask
  for a login inside the web view. The app says so on its setup screen. (My call; could change later.)

### 2. The app session

- The hub stores app sessions in a small store (one record per phone: id, user, role, name of the phone, created, last
  used, public key). This is new: browser sessions are stateless cookies. A stored record lets the owner see and end a
  phone's login in Settings.
- At redeem, the app sends the public half of a new Keystore key (P-256, no user check, not the approval key). Each call
  of the app carries a short proof signed with that key (method, path, time, random id; checked like `Hub-Proof`). A
  stolen session id is useless without the key. (Choice of mine to keep: it costs one signature per call.)
- Lifetime: 30 days since last use, configurable (`app_session_days`). `allowed_users` is checked on every call, as
  today. A role change at the provider reaches the app at its next login, as for a browser cookie; the owner can end the
  phone's session to force it.
- The app session is accepted on `/cli/api` (next to the CLI's ID token) and on the new `/app/api` routes below.

### 3. The web view's cookie

- `POST /app/api/web-session` returns a normal browser session (the same signed cookie value as a browser login, with
  the same lifetime). The app sets it with `CookieManager.setCookie` for the hub's address only (`Secure`, `HttpOnly`,
  `SameSite=Lax`) before it loads the page.
- When the page gets a 401, the web UI asks the shell for a new cookie through the bridge (decision 5) instead of
  starting a browser login. When the app session itself has ended, the app shows its native "Log in again" screen.
- Logging out in the web UI inside the shell ends the app session too (through the bridge).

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
| `approve {kind, id}` | Loads the request from the hub itself, decodes it natively, shows the native approval prompt, signs with the Keystore key after the biometric, sends it to the hub. Answers `done`, `denied` or `failed` |
| `deny {kind, id}` | Sends the deny, no prompt |
| `phone` | The phone's status: joined vault slot, sudo signer, key in StrongBox or TEE |
| `join` / `leave` | Starts the existing join or leave flow of phase 4 (the native parts) |
| `push {on}` | Turns UnifiedPush on or off |
| `webSession` | Gets a new cookie (decision 3) and answers when it is set |
| `logout` | Ends the app session and shows the first-run screen |
| `browserStep {url}` | Opens a hub page in a Chrome tab (decision 6) and answers when it returns |

- The bridge never returns a secret or a signature to the page. `approve` signs over data that the app fetched and
  decoded itself, so a changed page can make the prompt appear but cannot change what it shows or approve on its own.

### 6. Passkey steps in a Chrome tab

- In the shell, SSH approvals use the phone's key, not a passkey. Passkeys are needed only for rarer steps: confirming a
  new phone, adding or removing unlock methods, and authentik's own sudo step. In the shell the web UI routes each of
  them through `browserStep`.
- The page in the Chrome tab needs a login there, because Chrome's cookies are not the web view's. The app asks
  `POST /app/api/browser-step {path}` for a one-time link (60 s, one use, bound to the app session and to that path).
  The hub swaps it for a browser cookie limited to that path and its API calls.
- The page does the whole step itself. The vault's secret (PRF output) goes from the page to the hub, never to the app.
  At the end the page returns to `io.github.kbirger.clauderc:/step?id=<step>&result=done|failed|cancelled`, which is
  useless to anyone else.
- authentik's own steps (its login, its sudo flow) open as plain Chrome tabs on authentik's site.

### 7. Background work stays native

Push, the notification and its Deny action, and the request poll after a notification run without the web view, with
the app session (decision 2). Approve from a notification opens the web view at the request's page, which calls
`approve` (one path for approvals).

## Hub and web UI changes

- Hub: `/auth/app/start`, the app branch of `/auth/callback`, `/auth/app/redeem`; the app session store and its proof
  check; `/app/api/web-session`, `/app/api/browser-step` and its swap route; app sessions accepted on `/cli/api`;
  Settings API to list and end phone sessions. Remove the `assetlinks.json` route.
- Web UI: bridge detection; in the shell, `Settings > Phone app` (today a QR code to install the app) becomes the This
  phone page, fed by the bridge; push from the bridge, approve with this
  phone on SSH and sudo requests, passkey steps through `browserStep`, 401 handling through `webSession`, a Phones
  section in Settings. In a browser nothing changes.
- App: drop the CLI client login, the tab bar and the native Requests, Dashboard and This phone screens; add the login of
  decision 1, the session and its proof, the cookie, the bridge, the Chrome-tab steps; remove the web view WebAuthn code.
  The phase 4 key, join, push and decoder code stays.

## Security notes

- The web view now loads hub code next to an app that holds keys. This reverses an anti-goal of the phase 4 spec. It is
  acceptable because the bridge carries requests only, every approval shows a native prompt over natively decoded data,
  and the bridge is limited to the hub's origin.
- App links carry only a login ticket (needs the verifier), or a step id and result.
- The app session needs its Keystore key for every call.

## Tests

- Hub: start/callback/redeem (wrong verifier, reused or late ticket, bad challenge, refused user); proof check (wrong
  key, old time, replayed id); web-session and browser-step (one use, path limit, expiry); session list and end;
  trusted-network skips the login; browser login unchanged.
- Web UI: shell detection, app-only controls hidden in a browser, 401 through the bridge.
- App: the login state machine and redeem with a mock hub; the bridge's origin rule and message parsing; approve shows
  natively decoded data. Hand test on the owner's phone.

## Non-goals

- iOS (phase 6). The same design should carry over to `WKWebView` with `WKScriptMessageHandler`.
- `proxy-jwt` mode in the app.
- Offline use.

## Open questions

- Should the CLI also move to hub-owned sessions later, so that authentik needs one client only?
- Is 30 days the right default for an app session?

## Builder check

A first pass against `main` and PR 217 (2026-12-16): the hub's browser login keeps its state and PKCE verifier in a
state cookie (`OidcLoginFlow`, `/auth/login`, `/auth/callback`), so the app branch fits there; `/cli/api` checks bearer
ID tokens in `cliBearerAuth`, which gets a second accepted kind; the web push target for both SSH and sudo is `/access`;
`Settings > Phone app` exists from phase 4 task 6. A full check against the phase 3 branch comes before approval.
