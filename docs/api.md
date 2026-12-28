# HTTP API

The web UI and the CLI use this API. Every route under `/api` needs a browser session. The CLI uses the same handlers under `/cli/api` with `Authorization: Bearer <ID token>`. The hub checks the role on every route. A route that has no policy entry needs `admin`.

The command-line client uses the same handlers under `/cli/api` with `Authorization: Bearer <ID token>`:
`GET /cli/api/me`, the host routes below, and the host management routes `POST /cli/api/hosts/probe
{url, server_name?}`, `POST /cli/api/hosts {id, name?, url, server_name?, fingerprint, force?}` and
`DELETE /cli/api/hosts/:id`. `GET /cli/config` returns `{issuer, client_id}` and, when a role scope is set, `role_scope`. It needs no token. A hub with no CLI client but with the app login answers `{login: "hub"}`. All its answers (also `{login: "trusted-network"}`) carry `approver: {api, sshDevice, sudoDevices}`, what the hub offers the phone app: the version of its routes, `device` unlock methods, and device-signed sudo tickets. `approver.appLogin: true` means the hub logs the phone app in itself (`GET /auth/app/start`, `POST /auth/app/redeem`, `POST /auth/app/renew`, and `POST /cli/api/browser-step` for passkey steps in a browser tab). Read [Phone app login](authentication.md#phone-app-login).

`GET /instances`, `POST /instances {path, name?, user?, addTrust?}` (201), `DELETE /instances/:id`,
`GET /instances/:id/logs`, `GET /users`, `GET /fs?path=&user=`,
`POST /fs/mkdir {parent, name, user?}`, and `GET /api/me`. Unauthenticated `GET /healthz` for liveness.

- `GET /users` returns `{selectable, default, users: [{name}]}`. `selectable` is false when the node cannot switch users.
- `user` on `POST /instances` is the user that runs the unit. It defaults to the configured `service_user`. An unknown user, or any
  other user when `selectable` is false, gets a 400.
- `addTrust: true` adds the folder to that user's trust file. The server never adds trust unless the request says so.
- `user` on `GET /fs` selects the user whose trust is shown. Each directory entry always carries `trusted`, true or
  false. If `user` is omitted, `trusted` is for the configured `service_user`.
  A directory entry below a root also carries `kind`, either `git` or `github`. A regular folder has no `kind`.
  The roots-level listing has no `kind`. The listing itself carries `trusted` for the open folder. The roots level and
  an older node leave it out.
- `user` on `POST /fs/mkdir` is the user that owns the new folder. The rules are the same as for `user` on
  `POST /instances`. If `user` is omitted and the node runs as root, the folder belongs to the configured
  `service_user`. The roots do not follow `user`.
- A start in an untrusted folder gets `428 {error, code: "untrusted", user, path}`. Retry with `addTrust: true` to trust it.
  `POST /instances/:id/restart` answers the same 428 and stops nothing. Its body is optional: `{addTrust?}`.
- A start in a folder that already has an instance gets `409 {error, instance}`. The `error` names the user that runs it,
  for example `already running in this directory as alice`.

Since multi-host support these instance and filesystem routes live under a host:
`/api/hosts/<id>/instances`, `/api/hosts/<id>/users`, `/api/hosts/<id>/fs`, ... (use `local` for the hub's own host), and
`GET /api/hosts` lists the hosts. A node serves the same routes at `/api/...` plus `GET /api/node`,
authenticated by bearer token only. The CLI reaches the same routes at `/cli/api/hosts/<id>/instances`,
`/cli/api/hosts/<id>/users` and `/cli/api/hosts/<id>/fs`. A node that is too old to serve `/users` returns 404. The web
UI then hides the selector and the locks.

Clone routes (see [Cloning a repo](web-ui.md#clone-a-github-repository)). Each one exists under `/api/hosts/<id>/...` on the hub and
under `/api/...` on a node. A node that is too old answers 404.

- `GET /node` returns `{ok, name, version, clone, clients}`. `clone` is a boolean. It is false when the node has no clone support. `clients` lists the client copies on the node with their versions.
- `POST /clone {repo, parent, user?}` returns 202 `{id, path}`. `path` is the new folder.
- `GET /clone/:id` returns `{state, path?, error?}`. `state` is `running`, `done` or `failed`.
- `GET /github/repos?user=` returns `{groups: [{owner, repos: [{name, private, pushedAt}]}]}`. If no login exists, it
  returns 409 `{error, code: "github-login-required"}`.
- `POST /github/login {user?}` returns 202 `{id, code, url}`. Always send a body, for example `{}`.
- `GET /github/login/:id` returns `{state, error?}`. `state` is `pending`, `done` or `failed`.

Version routes (see [Version check and updates in the web UI](updates.md#version-check-and-updates-in-the-web-ui)). They exist on the hub only.

- `GET /latest` returns `{version, checkedAt}`, the latest GitHub release. If GitHub never answered, it returns 503.
- `GET /updates` returns the update record of each machine.
- `GET /events` is a server-sent event stream. The CLI reads it at `GET /cli/api/events`. The first event is
  `snapshot`. Its data is `{ updates, logs, presence }`. `updates` is the record of each machine. `logs` maps a host id
  to its last lines, each `{ line, at }`. `presence` lists `{ host, status, version?, reason?, at }` for each node.
  Then three events follow. `update` carries a changed record entry. `log` carries a new line, `{ host, line, at }`.
  `presence` carries a changed status of a node. The hub also sends keepalive comments.
- Each entry of `GET /hosts` also carries `clientVersion`, `noClient`, `stale` and `target`.

Event route of a node. The hub opens it for each node, with the same authentication as the other node routes.

- `GET /api/events` is a server-sent event stream. The first event is `snapshot` with `{ version, update, sessions, instances }`. After the later checks of the authentik blueprint ended, it also has `authentikCheck` with `{ id, error? }`. The `authentik.check` event has the same data. No `error` means that authentik matches the release.
  `sessions` is the last sessions payload of the node, or `null` before the first scan. The kept
  lines of the current update follow as `log` events, each `{ line, at }`. Then each step of an update sends a `step`
  event, and each line sends a `log` event. A watched process tree sends `processes` events (see
  [The node routes](#the-node-routes)). The node sends keepalive comments. A node accepts 8 open connections.
  The ninth gets 429.

### The instance list and memory

Each entry of `GET /instances` can have `memory`, in bytes. It is the process memory of the instance, with its background sessions. On Linux it is the anonymous memory of the unit, and on Windows the private bytes of the process tree. A paused instance, or one that cannot be read, has no field. The answer has the header `x-instances-read-at`, the time of the read by the node clock.

`GET /api/instances/events` on the hub is a server-sent event stream for browsers, with the role `read`. The first event is `snapshot` with `{ hosts }`. Each entry is `{ host, instances }`. A `host` event replaces one entry. `host.status` is `ok`, `offline`, `error`, `loading` or `unsupported`. A node that is too old to send its list is `unsupported`.

A node sends `instances` events with `{ scannedAt, instances }` on its event stream. `POST /api/instance-watch` is the heartbeat of the hub. For 60 000 ms after a call, the node reads its list every 5 seconds. Without a call, it reads every 5 minutes. For memory alone, it sends an update only after a change of at least 16 MiB and 5 percent. The call writes no audit line.

### Start a session in the background

`POST /api/hosts/<id>/instances/<instance>/sessions/<session id>/background` on the hub starts a session as a Claude Code background session with Remote Control on. The CLI uses the same path under `/cli/api`. The role `write` is needed. The body is `{ "restart": true }` or `{}`. If a process holds the session, send `restart: true`. The node then stops that process first. Without it, the node refuses a session that a process holds. The hub writes an audit line with `action=background`.

A node serves the same route at `POST /api/instances/<instance>/sessions/<session id>/background`. The call can take about 120 seconds, so the hub waits up to 150 seconds for the node.

If the session runs in the background, the answer is 200 `{ "short": "<8 hex>" }`. The short id is the first 8 characters of the session id. Any other answer is a status with `{ "error": "<text>" }`:

- 400 for a body that is not valid.
- 409 when the session belongs to a Remote Control server, is already remote controlled, or has a start or a stop in progress. A session that a process holds also gets 409 unless `restart` is true.
- 501 when the node cannot do it. These are the cases:
  - A user-scope node without lingering.
  - An instance without a `claude` program.
  - A node whose instance backend does not have the methods for background sessions.
  - A platform other than Linux and Windows.
- 502 or 500 after a failed step.

### Stop a session

`POST /api/hosts/<id>/instances/<instance>/sessions/<session id>/stop` on the hub stops one live session. The CLI uses the same path under `/cli/api`. The role `write` is needed. The call has no body. The hub writes an audit line with `action=stop`. The hub waits up to 60 seconds for the node.

A node serves the same route at `POST /api/instances/<instance>/sessions/<session id>/stop`. The node decides from the live session file. For a background session (`kind: bg`), it runs `claude stop`. For a session of a `claude remote-control` server, it sends SIGTERM to the process, and SIGKILL after 10 seconds. Before any signal, it checks the process start time, the owner and the program. The node writes one log line, `stop session=<id> status=<n>`, for every outcome.

If the process is gone, the answer is 200 `{ "stopped": true }`. Any other answer is a status with `{ "error": "<text>" }`:

- If the session is not live, 409 `This session is not running.`
- If the session is a live terminal session, 409 `This session cannot be stopped from here.`
- If an identity check fails, 409 `The session's process changed. Try again.` A live process without a start time gets this answer too.
- If a start or a stop of the same session runs, 409 `Another action for this session is already running.` Start and stop share one lock for each session.
- If the process is still live after the waits, 500 `The session did not stop.` After `claude stop`, the wait is 15 seconds. After the signals, the waits are 10 plus 5 seconds.
- If `claude stop` fails, 502 `Claude Code could not stop the background session.`
- For a platform other than Linux and Windows, or for an instance without a `claude` program, 501 `Background sessions are not available on this host.`

The live part of each session in the session list has the field `background`. It is `true` for a live session whose session file has `kind: bg`. The web uses it to show the stop button.

## The list of all sessions

`GET /api/sessions` on the hub (and `GET /cli/api/sessions` for the CLI) lists the sessions of every instance on every host. The role `read` is enough. The hub answers from its own store, which holds the last list of each host. It calls no node, so a node that is down does not slow the answer. The hub does not sort the rows. The answer is:

```json
{
  "sessions": [
    {
      "id": "...",
      "root": "...",
      "startedAt": "...",
      "lastActiveAt": "...",
      "instance": { "id": "...", "name": "...", "path": "...", "state": "active" },
      "host": { "id": "local", "name": "hub" }
    }
  ],
  "hosts": [{ "id": "local", "name": "hub", "status": "ok", "scannedAt": "2026-01-01T00:00:00.000Z" }]
}
```

The fields of a session are the fields of `GET /instances/:id/sessions`, plus `instance` and `host`. The node adds three fields to each session. The hub passes them on without a change. The list of one instance, `GET /instances/:id/sessions`, has the same three fields.

- `origin` says how the session started. It is `server` for a session of a `claude remote-control` server (a version 5 id). For a live session with a version 5 id, the live file decides. With `entrypoint: sdk-cli` the session is `server`, the same fact that the stop checks. With another entrypoint, or none, a terminal resumed the session, and it is `terminal`. It is `background` for a background session. Its live file has `kind: bg`, or `~/.claude/jobs` has a job with its id. It is `terminal` for a session that a terminal started (first transcript record with `entrypoint: cli`). It is `script` for a script (`entrypoint: sdk-cli` and a version 4 id). If none of these applies, the field is absent. An older node does not send it.
- `remoteControl` is `true` for every server session, running or not, and for a live session that has a connection. Otherwise it is `false`.
- `claudeUrl` is `https://claude.ai/code/session_<id>`. If the node does not know a valid claude.ai id, it sends no link. The web shows a link only for an address of exactly this form. A server session that the node never saw running has no link.

The `status` of a host is one of these:

- `ok`: the list of the host is in the rows.
- `offline`: the node watcher says the node is not online. The host has no rows, and `error` gives the reason.
- `error`: the watcher reports an error for the node. The host has no rows.
- `unavailable`: the node has no session files, so it cannot list sessions.
- `loading`: the hub has no list of this host yet. This is the case just after a hub start or after a host is added.

A host with the status `ok` can also have `truncated: true`. Then the node sent only its newest rows, because the whole list was too large. The field is absent when the list is whole. Read [Known limits](session-files.md#known-limits).

A host that has no rows still gives status 200 for the call. The `unsupported` status does not exist.

`GET /api/hosts` gives each host a field `sessions` (`HostInfo.sessions`). It is `false` when the node has no session files, and `true` otherwise. The web app uses it to hide the Sessions button of an instance. The host `local` also has `hubOnly: true` when the hub [runs no sessions](configuration.md#a-hub-without-sessions). The entry is then only the hub and its update.

A running session in this list and in the sessions stream can have `memory`, in bytes. It is the memory of the session process and all its descendants. On Linux it is the anonymous memory (`RssAnon`), and on Windows the private bytes. A node reads it only while a hub watches. The field is absent for a session that does not run and for an older node. If a read fails or takes more than 3 seconds, the list does not wait for it, and a running session keeps its last number. A session has no field if there is no earlier number, or if a good read finds no processes for it. A move of the number alone updates the list only if it is at least 16 MiB and 5 percent. `GET /instances/:id/sessions` has no `memory`. Read [Session memory and process trees](session-files.md#session-memory-and-process-trees).

### The sessions stream

`GET /api/sessions/events` is a server-sent event stream for browsers. It is a GET, so the CSRF rule does not apply. It sends two events:

- `snapshot` has the same body as `GET /api/sessions`. It is the first event. The hub sends a new `snapshot` after a host is added, removed or renamed.
- `host` has `{ host, rows }`. It replaces the status and the rows of one host and keeps the others. The hub sends it when the list of the host changes, and when the presence of the host changes.

The hub sends keepalive comments. Each open stream counts as one viewer of the beat loop. Read [The list of all sessions](session-files.md#the-list-of-all-sessions).

### The process tree stream

`GET /api/process-trees/events?host=<host>&instance=<instance>&session=<session id>` is a server-sent event stream for browsers. It carries the process tree of one session. The role `read` is enough. The route is not under `/cli/api`.

A bad id gives 400 with `{ "error": "invalid host id" }`, `invalid instance id` or `invalid session id`. An unknown host gives 404 `unknown host`. The host `local` is the hub itself.

Each event has the name `tree`, and its data is the whole state:

```json
{
  "status": "ok",
  "scannedAt": "2026-01-01T00:00:00.000Z",
  "processes": [{ "pid": 100, "ppid": 1, "name": "claude", "bytes": 300000000, "total": 350000000 }]
}
```

`bytes` is the memory of the process itself. `total` adds all its descendants. A process can also have `target`. Read [The process labels](session-files.md#the-process-labels). If the tree has more than 200 processes, the event has `truncated: true`. The node then keeps the processes with the largest `bytes`, each with all its parents. Each `total` still counts the processes that were cut.

| `status`      | Meaning                                                                                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loading`     | The hub has no sample yet.                                                                                                                                                                                                                         |
| `ok`          | `processes` is the tree.                                                                                                                                                                                                                           |
| `ended`       | The session has no running-session file, or the node does not know the instance.                                                                                                                                                                   |
| `error`       | The node could not read the processes, one read took more than 3 seconds, or the reader found no process for the root of the running-session file. It is also the status when the node answers the watch with a status other than 2xx, 404 or 429. |
| `offline`     | The node is not online.                                                                                                                                                                                                                            |
| `unsupported` | The node answers 404 to the watch. It is older than the hub. The hub then stops the watch calls to that node until its presence changes, for example when it restarts after an update.                                                             |
| `busy`        | The node already holds its limit of process watches.                                                                                                                                                                                               |

The first event comes at once. The hub then sends an event for each change. A sample that differs only in `scannedAt` is not sent again. The hub also sends keepalive comments. While at least one stream is open for a session, the hub calls the watch route of the node at once and then every 20 seconds, except after a 404. All viewers of one session share this watch.

### The node routes

A node serves `GET /api/sessions` with the answer `{ scannedAt, sessions }`, with `instance` on each session. It answers from a copy in memory. The hub does not use this route now. It stays for debugging with `curl`.

A node also serves `POST /api/sessions/watch`. The hub calls it with the body `{}` as a heartbeat. The answer is 204. Each call keeps the node in the active mode for 60 000 ms. The node sends its sessions to the hub in `GET /api/events`: the `snapshot` event has a field `sessions`, and the `sessions` event has `{ scannedAt, available, sessions }`. If the list is over 900 000 bytes of JSON, the node sends only the newest rows that fit and adds `truncated: true`. The node writes no audit line for this heartbeat.

`POST /api/process-watch` with `{ "instance": "<instance id>", "session": "<session id>" }` is the heartbeat for the process tree of one session. The answer is 204. A bad id gives 400. A node holds at most 8 watches. A new watch above this limit gets 429. A watch ends 60 000 ms after its last call. The node writes no audit line for this call.

While a watch runs, the node reads the tree, and reads it again 5 seconds after each read ends. It sends a `processes` event on `GET /api/events` with `{ instance, session, scannedAt, state, processes, truncated? }`. `state` is `ok`, `ended` or `error`. The node sends a new event if the state or the set of processes changed, if a label changed, or if the `bytes` or the `total` of a process moved by at least 1 MiB. Each further call for the watch also sends the latest sample again, so a hub that reconnects gets it. The `snapshot` event holds no process trees. The hub checks each event and drops it whole if a part is not valid, for example with more than 200 processes.

## SSH routes

The SSH routes are under `/api/ssh` and `/cli/api/ssh`. A target is a machine that a node reaches with SSH. A grant is a time-limited approval that lets one session use the key of a target. An unlock is the secret of one unlock method, a passkey or the passphrase. It opens the vault, which opens the keys. Read [SSH delegation](ssh-delegation.md) for what these mean.

- If SSH delegation is not built in, the hub has no SSH routes. Each write writes one audit line.
- A `write` user can read `GET /status`, `GET /targets` and `GET /grants`. Every other route needs the `admin` role.
- Until `POST /setup` has run, every route except `GET /status` and `POST /setup` answers 409 "SSH access is not set up".
- An unlock in a body is `{method, secret, credentialId?, slotId?}`. The `method` is `prf`, `passphrase` or `device`. The `secret` and the `credentialId` are base64url text. The `credentialId` names the passkey, and only a `prf` unlock may have it. It can stay out when the hub has one passkey only. A `device` unlock comes from the phone app: it needs the `slotId` of its method, its `secret` has exactly 32 bytes, and only a hub on the vault accepts it. Another method must not have a `slotId`.
- A hub that still keeps its keys in `keys.json` (version 1) takes only the method of that file, and has no unlock methods. It opens its keys for grants, but it refuses a new key with 409 until the owner moves it to the vault. Read [Unlock methods](#unlock-methods).
- A bad unlock gets 400. A wrong unlock, or one that matches no unlock method, gets 403. If the unlock methods change while an approve runs, the approve gets 409 "the unlock methods changed: approve again". A node that fails or cannot be reached gets 502. A 404 names a target or a grant that does not exist.
- No route returns a private key or an unlock. Only `POST /setup` returns the recovery code, and only once.
- The provisioner key, the maintenance requests and the stale provisioners are in [SSH provisioner routes](#ssh-provisioner-routes). The routes there are not repeated here.

### Setup and recovery

- `GET /status` has the role `write`. The answer is 200 `{setUp, vaultVersion, slots, otherSlots, method?, credentialId?, pendingRewrap, pendingProvisionerRewrap, hasKeys, nodes}`.
- The `vaultVersion` is 2 for a hub on the vault and 1 for a hub on `keys.json`. The `slots` are the unlock methods of the vault, each `{id, type, name, credentialId?, addedAt, lastUsedAt?}`. The `type` is `prf`, `passphrase` or `device` (the phone app). The `otherSlots` are unlock methods of a type that this release does not know, such as those that a later release added, each `{id, name}`. The hub keeps them in the file, never opens with them, and counts them toward the limit of 10. `DELETE /unlock/slots/:id` removes one, and a rotation or a recovery removes them all. On a version 1 hub, `method` and `credentialId` are the one unlock method. On the vault, they name the type of the first method that is not `device` and the first passkey, for an older client.
- The field `nodes` is a list of `{host, enabled, sourceAddress}`, one for each host. The fields `pendingRewrap` and `pendingProvisionerRewrap` are lists of target ids.
- `POST /setup` has the role `admin`. The body is a new unlock method, `{id, secret, credentialId?}`, as `POST /unlock/slots/begin` started it. A `prf` method needs `credentialId`, and the other types must not have it. A `device` method has a secret of exactly 32 bytes.
- If setup has run already, `POST /setup` answers 409. A bad body gets 400. The answer is 200 `{recoveryCode}` with `cache-control: no-store`.
- `POST /recovery/begin` has the role `admin`. The body is `{code, id, secret, credentialId?}`: the recovery code and a new unlock method, with the rules of `POST /setup`.
- The code opens the vault, and the new method becomes the only one. The answer is 200 `{slot}`. All active grants end with the reason `revoked`. A wrong recovery code gets 403. On a version 1 hub, the recovery moves the keys to the vault in the same step.
- `PUT /nodes/:host` has the role `admin`. The body is `{enabled, sourceAddress}`. The `enabled` field is a boolean, and `sourceAddress` is text.
- The answer is 200 `{host, enabled, sourceAddress, pushed}`, with `staleProvisioners` for `local`. If a node did not get its target list, `pushed` is false.
- An unknown host gets 404. A source address that is not valid gets 400.

### Unlock methods

The hub keeps the keys in a vault: each key is sealed to one vault key. Each unlock method, a passkey or one passphrase, holds its own sealed copy of the vault key. Any one of them opens every key. Read [The vault and its unlock methods](ssh-delegation.md#the-vault-and-its-unlock-methods).

- `GET /unlock` has the role `admin`. The answer is 200 `{slots, legacyKeys, pendingPhones}`. The `slots` are `{id, type, credentialId?, salt}`, one for each unlock method. A client needs the salt to make an unlock. On a version 1 hub, `slots` is empty and `legacyKeys` is a list of `{key, salt}`, one for each key of `keys.json`, for the move to the vault. The `pendingPhones` are the phones that wait for a confirm, each `{id, name, code, expiresAt}`, and never hold a secret.
- `POST /unlock/slots/begin` has the role `admin`. The body is `{type, name}`. The `type` is `prf`, `passphrase` or `device`. The `name` is 1 to 40 characters. The answer is 200 `{id, salt}`. The client makes the secret of the new method with this salt and sends it within 5 minutes. This route works before the setup too.
- `POST /unlock/slots` has the role `admin`. The body is `{id, secret, credentialId?, unlock}`: the new method and the unlock of a method that exists. The answer is 200 `{slot, slots}`.
- `POST /unlock/slots/pending` has the role `admin`. The phone app calls it to join the vault. The body is `{name, secret}`: a name of 1 to 40 characters and the 32 byte device secret in base64url. The answer is 200 `{id, code}`: the id that the method will have, and 6 digits that the phone shows. The phone waits 10 minutes, and at most 3 phones wait at once (409 for a fourth). A hub that is not set up, or still on `keys.json`, answers 409.
- `POST /unlock/slots/:id/confirm` has the role `admin`. The owner compares the code and confirms the phone with the unlock of an existing method. The body is `{unlock}`. The answer is 200 `{slot, slots}`. A wrong unlock gets 403 and the phone keeps waiting. An unknown or expired `id` gets 404. The phone polls `GET /unlock` until its id is in `slots` or gone from `pendingPhones`.
- A vault has at most 10 unlock methods, and one passphrase at most. A passkey that is there already, an unknown or expired `id`, a bad name or a wrong `credentialId` gets 400.
- `DELETE /unlock/slots/:id` has the role `admin`. The body is `{unlock}`, the unlock of another method. The answer is 200 `{slots}`. The last method cannot go, and neither can the last passkey or passphrase while a phone app is left, so the browser keeps a way in: both get 409. An unlock of the method itself gets 403.
- `POST /unlock/rotate` has the role `admin`. The body is `{unlock}`. The hub makes a new vault key and seals every key to it again. The method of the unlock and the recovery code are kept. Every other method is removed, and every active grant ends. The answer is 200 `{slots}`. The web UI has no button for it.
- `POST /unlock/migrate` has the role `admin`. It moves a version 1 hub to the vault. The body has a new unlock method `{id, secret, credentialId?}` and exactly one proof: `code` (the recovery code), `passphrase` (the passphrase of `keys.json`, base64url) or `secrets` (an object from each key of `legacyKeys` to its passkey secret). The answer is 200 `{slot}`. The recovery code stays the same. The hub renames `keys.json` to `keys.v1.json`.
- A hub on the vault gets 409 from `POST /unlock/migrate`. A version 1 hub gets 409 from the other routes of this section.

### Targets

- `GET /targets` has the role `write`. The answer is 200 with the list of targets.
- A target has `id`, `address`, `port`, `account`, `systemType`, `nodes` and `state`. It can have `managedHost`, `keyFile`, `hostKey`, `keyFingerprint` and the provisioner fields.
- `POST /targets` has the role `admin`. The body needs `id`, `account`, `systemType` and `nodes`. A node that the hub does not know gets 400. A hub that runs no sessions does not know `local`. The `systemType` is `linux`, `windows`, `synology` or `dropbear`.
- The body can have `managedHost`, `keyFile`, `address` and `port`. The default `port` is 22. A managed `linux` target without `keyFile` gets `authorized_keys.claude-rc`. The `keyFile` `authorized_keys` stores no key file. A target needs an `address`, or a `managedHost` from which the hub takes it.
- For `managedHost` set to `local`, the hub cannot tell the address, so it uses the source address of `local`. Without one, the answer is 400.
- The answer is 201 with the target. A bad body gets 400. An `id` that exists gets 409.
- `GET /targets/:id` has the role `admin`. The answer is 200 with the target and `notes`, a list of install notes for its system type.
- `PATCH /targets/:id` has the role `admin`. The body has `state`, `nodes` or both. The `state` is `disabled` or `draft`. The field `confirm` is a boolean.
- The answer is 200 with the target. It adds `pushed` for a new `nodes` list, `installLine` for an external target with a key, and `lineUpdated` for a managed target.
- A body with neither field gets 400. A target in a retire or another change gets 409. A new list with no usable source address gets 409.
- If the managed target did not take the new key line, the answer is 502 and the list stays as it was. A target with a provisioner is in [Changed routes](#changed-routes).
- `DELETE /targets/:id` has the role `admin`. The answer is 200 `{id, account, address, port, systemType, managed, line}`. The grants of the target end.
- The field `line` is `removed`, `not-found`, `failed` or `manual`. It can also have `detail`, `comments` and `script`.
- A target in a retire or another change gets 409. The other cases are in [Changed routes](#changed-routes).
- `GET /targets/:id/salt` has the role `admin`. The answer is 200 `{salt, method, credentialId?}`. A version 1 client needs the salt to make the unlock of a key. A client on the vault uses `GET /unlock` instead.
- The query `key` is `main` or `provisioner`. Another value gets 400. A target in a retire gets 409.
- `POST /targets/:id/rewrap` answers 410 "a recovery needs no re-lock any more: update the client". A recovery opens the vault in one step.
- `POST /targets/:id/key` has the role `admin`. It has no body: the hub seals the new key to the vault, so it needs no unlock. It makes the main key. The answer is 200 `{publicLine, fingerprint, installLine, notes}`.
- A target that has a key, or has no node with a source address, gets 409. A target in a retire or another change gets 409. A version 1 hub gets 409 until it moves to the vault.
- `GET /targets/:id/provision` has the role `admin`. The answer is 200 `{shell, script}`. The script installs the key line on the target. The `shell` is `sh` or `powershell`.
- A target with no node that has a source address gets 409.

### Host keys and tests

- `POST /targets/:id/scan` has the role `admin`. The body is `{node}`. The node reads the host keys of the target. The hub does not store them.
- The answer is 200 `{keys}`, a list of `{line, fingerprint}`. A node that is not in the list of the target gets 409.
- `POST /targets/:id/pin` has the role `admin`. The body is `{hostKey}`, one line `<type> <base64>`. The answer is 200 with the target. A bad line gets 400.
- A new host key goes to the nodes of the target. If it replaces another key, the active and the pending grants of the target end with the reason `target-disabled`. The first pin ends no grant. This holds for `pin-managed` too.
- `POST /targets/:id/pin-managed` has the role `admin`. It has no body. The managed node reads its own host key, and the hub pins it. The answer is 200 `{keys}`.
- A target that is not managed gets 409. A node that returns no key gets 502.
- `POST /targets/:id/authorize` has the role `admin`. It has no body. The managed node puts the key line into the key file of the account. The answer is 200 `{ok: true}`. For a `linux` target with a key file other than `authorized_keys`, the answer also has `sshdCheck`, which is `passed` or `skipped`.
- A target that is not managed gets 409. A target with no usable source address gets 409. A failed node gets 502.
- `POST /targets/:id/test` has the role `admin`. The body is `{node, unlock}`. The hub makes a test grant and runs `ssh` from the node.
- The answer is 200 `{ok, error?}`. A good test sets the state of the target to `ready`. A node that is not in the list of the target gets 409.
- A wrong unlock gets 403 and the test grant is denied. A target with no pinned host key gets 409.

### Grants

- `GET /grants` has the role `write`. The answer is 200 with the list of grants.
- A grant has `id`, `nodeId`, `instanceId`, `targetId`, `minutes`, `test`, `state` and `requestedAt`. The `state` is `pending`, `active` or `ended`.
- A grant can have `reason`, `trigger`, `approvedAt`, `endsAt`, `approvedBy`, `endReason` and `maintenance`. The `trigger` is `connect` when an SSH connection started the request. Such a grant has no `reason`.
- `POST /grants/:id/approve` has the role `admin`. The body is `{unlock, minutes?}`. The field `minutes` is a number of at least 1. The hub cuts it to its maximum.
- The answer is 200 with the grant. A grant that is not pending gets 409. A target with no pinned host key gets 409. A wrong unlock gets 403.
- A target that waits for a re-wrap gets 409. A maintenance grant is in [Changed routes](#changed-routes).
- `POST /grants/:id/deny` has the role `admin`. It has no body. It ends a pending grant. The answer is 200 with the grant. Another state gets 409.
- `POST /grants/:id/revoke` has the role `admin`. It has no body. It ends an active grant. The answer is 200 with the grant. Another state gets 409.

### The node SSH routes

A node serves its SSH routes under `/api/ssh`, with bearer token authentication. Only the hub calls them. They have no roles. A node without SSH grants answers 501 on the grant routes. The managed routes work on every node.

- `GET /status` answers 200 `{ssh, dir, reason?}`. If the node has an `ssh` client, `ssh` is true. If the grant folder is ready, `dir` is true.
- `POST /grants` starts an agent for a grant. The body has `grantId`, `instanceId`, `targetId`, `publicKey`, `address`, `port`, `account`, `hostKey` and `endsAt`. It can have `requestId` and `trigger`.
- With `trigger: "connect"`, the node starts no agent and writes no files, because the agent of the instance uses the grant. The answer is then 200 `{}`.
- The answer is 200 `{socket, config}`. A bad field gets 400. A grant that exists gets 409. A request that no session waits for gets 409.
- `POST /requests/:requestId/reject` takes `{reason}` and answers 204. It ends the wait of a session. A bad `reason` gets 400.
- `PUT /targets` takes `{connectRequests, targets}`. A target is `{id, account, address, port?, publicKey?, hostKey?}`. The node lists these targets to its sessions. The answer is 204.
- `connectRequests: true` says that the hub takes requests from an SSH connection. The node then offers each target with a `port`, a `publicKey` and a `hostKey` to a plain `ssh`. An old hub does not send these fields, and an old node ignores them.
- `POST /grants/:id/probe` runs `ssh` with the configuration of the grant. The answer is 200 with the result. An unknown grant gets 404.
- `POST /grants/:id/run` runs one command of the provisioner script through a maintenance grant. The body is `{command}`. The answer is 200 `{code, stdout, stderr}`, with at most 4096 bytes of each text. A command that the script does not have gets 400, an unknown grant 404, and the grant of an instance 409.
- `DELETE /grants/:id` ends the agent of a grant and removes its files. The answer is 204.
- `POST /sign-result` takes `{signId, signature}` or `{signId, error, code?}`. The `code` is `grant-ended` when the hub refuses because the grant is over. The signature is 64 bytes in base64. The answer is 204. An unknown `signId` gets 404. A bad signature gets 400.
- `POST /reset` ends every grant on the node. The answer is 204.
- `POST /scan` takes `{address, port}`. The answer is 200 `{keys}`, a list of `{line, fingerprint}`. A bad field gets 400.
- `GET /hostkey` answers 200 `{keys}` with the host key of the node.
- `POST /authorize` takes `{account, systemType, line, keyFile?}`. It adds the key line to the key file of the account. An account that the [run-as policy](configuration.md#run-as-policy) does not allow gets 403. The answer is 204. If the body has `keyFile`, the answer is 200 `{keyFile}`. For a `linux` target with a key file other than `authorized_keys`, the answer is 200 `{keyFile, sshdCheck}`. A root node first asks sshd for the list of the account. If the list does not name the file, the answer is 400. A node that is not root answers `skipped`.
- `POST /deauthorize` takes `{account, systemType, id, key, keyFile?}`. It removes the key line. The answer is 200 `{result}` with `removed` or `not-found`.
- Both managed routes answer 400 for a bad field or an account with no profile. If the script fails, they answer 500.

The node sends its SSH requests to the hub as events on `GET /api/events`:

- `ssh.request` has `{requestId, instanceId, targetId, minutes?, reason?, trigger?}`. With `trigger: "connect"`, an SSH connection started the request, and `minutes` and `reason` are missing.
- `ssh.sign` has `{signId, grantId, keyBlob, data, flags, binding?}`. The `binding` is `{hostKey, sessionId, signature}`, each in base64. It proves which server the connection is for.
- The hub signs only an SSH login for the account of the target with the key of the grant. If there is a `binding`, the login must also be for that connection to the pinned host. A grant with the trigger `connect` needs a `binding`.
- `ssh.instance-off` has `{instanceId}`. The hub ends the grants of that instance.

## Sudo routes

The sudo routes are under `/api/sudo` and `/cli/api/sudo`. Every route needs the `admin` role. Another role gets 403. Read [Sudo approval](sudo-approval.md) for what they mean.

### Requests

- `GET /requests` answers 200 with the list of pending requests. Each item has `id`, `nodeId`, `requestId`, `instanceId`, `reason?`, `createdAt`, `expiresAt`, `link`, `nonce` and `deviceOnly`. The `nonce` is the request in base64url, which a device signs. It is no secret: the approval page shows the same command. `deviceOnly` is true when the node accepts only device tickets. With authentik, a pending device change is in the list too, with an empty `nodeId`. A hub without sudo answers an empty list.
- `POST /requests/:id/deny` refuses a request. The answer is 204. An unknown or finished request gets 404.
- `POST /requests/:id/device-ticket` takes `{ticket}`, a device ticket for the request. The hub checks that the request waits and that the ticket is a signed token for it. Then it sends the ticket to the node, like an authentik ticket. The first valid ticket wins. The answer is 204.
- A request that is unknown or finished gets 409. A request whose session is gone gets 410. A node that did not take the ticket gets 502. A bad ticket gets 400.
- On a hub with no sudo, these routes answer 404.

On a hub without authentik, `GET /sudo/open/:id` answers 409 `authentik is not set up`. The node then gets the link `<public_url>/access` for a request. A hub without authentik refuses a request of a node that has no device, with `node <id> accepts no device tickets and the hub has no authentik`.

### Devices

- `GET /devices` answers 200 `{devices, pinned, missing, changes, nodes}`.
- `devices` lists the enrolled devices, each `{kid, name, approver, key, fingerprint, addedAt}`. `addedAt` is in milliseconds.
- `pinned` lists the devices that nodes report and the hub has not enrolled, each `{kid, name, approver, fingerprint, hosts}`. Such a device was pinned when the node was installed, or its removal was approved and no node applied it. `hosts` are the host ids of the nodes that report it. The hub has no key of such a device. `DELETE /devices/:kid` removes it like an enrolled device.
- `missing` lists the enrolled devices that nodes with sudo do not report, each `{kid, hosts, unapprovable}`. Such a node got sudo devices after the add. `hosts` can approve an add for themselves (authentik, or another device). `unapprovable` trust nothing that could approve it. A node whose device list is unknown, a node that an approved add still waits for, and a device with a pending change are left out. Read [A node that misses a device](sudo-approval.md#a-node-that-misses-a-device).
- `changes` lists the device changes, without their tickets. A change has `id`, `op`, `device`, `nodes`, `hosts`, `nonce`, `exp`, `createdAt`, `by`, `state`, `reason?` and `perNode`. An add also has `fingerprint` and `shortFingerprint`. The `state` is `pending`, `approved`, `denied` or `expired`. `perNode` maps a host id to `waiting`, `applied`, `already`, `expired` or `{refused}`. The hub tries a `waiting` node again, every minute until the change ends. A node stays `waiting` also when it answers an error that may pass, such as a timeout or a locked `elevate.json`. Only a final refusal of the ticket becomes `{refused}`, and the hub does not try it again.
- `nodes` maps a host id to the signers that the node reported, `{authentik, devices, kids?, node}`, or `null` for a node with no sudo. `devices` is the number of devices, `kids` their ids, and `node` the node name of `elevate.json`. A host that never answered is missing. The hub keeps the last answer of each node in its file, so an offline node still shows.
- `POST /devices` takes `{name, approver?, key}` and begins an add on every node with sudo. The `key` is the public JWK of the device. The `approver` defaults to the login name of the caller. The answer is 201 with the change.
- A change of the same device that waits gets 409. No node with sudo gets 422. A key that is not a P-256 public key, or a bad name, gets 400.
- `DELETE /devices/:kid` begins a removal on every node with sudo. The answer is 201 with the change. A `kid` that is not a device id gets 400. The same 409 and 422 apply. A removal that would leave every node with sudo with no signer gets 409 `the removal would leave <nodes> with no signer`: each node reported no authentik and this device as its only device. If only some nodes are in that state, the removal begins, and those nodes refuse it with `the node would have no signer`. Like every request that is not a `GET`, it needs the header `content-type: application/json` (the CSRF rule), also without a body. Without the header the answer is 415.
- `POST /devices/:kid/catch-up` begins an add of the enrolled device for only the nodes in its `missing.hosts`. The answer is 201 with the change. A device that the hub has not enrolled gets 404. A device that no such node misses gets 409 `no node that can approve it misses this device`. A change of the device that waits gets 409.
- `POST /devices/changes/:id/device-ticket` takes `{ticket}`, a device ticket for the change. The hub stores it and delivers it to every node of the change. The answer is 204. An unknown change gets 404. A change that is not pending gets 409. A ticket that is not for this change gets 400. A ticket of a key that no node trusts gets 400 `no node trusts the key d-...`. The same holds for a ticket with a bad signature, or with a wrong `sub`, `iss` or `aud`, for an enrolled device (`the ticket signature does not match device d-...`). The change stays pending, so the owner can sign again with the right device. The hub trusts a key if it is an enrolled device, or if a target node reports it, or if a target node has not reported its device list. A ticket whose header is not plain ES256 (another `alg`, or any `crit` member) gets 400 `the ticket is not signed with ES256 (and no crit)`, because every node refuses it.
- `POST /devices/changes/:id/deny` ends a pending change. The answer is 204. An unknown or finished change gets 404.
- On a hub without device changes, the device routes answer 404.

A change ends 24 hours after it began. The hub keeps a finished change for 7 days after its end time. The file is `<state_dir>/sudo/devices.json`.

### The node sudo routes

A node serves these routes under `/api/sudo`, with bearer token authentication. Only the hub calls them. They have no roles.

- `POST /requests/:id/link`, `POST /requests/:id/ticket` and `POST /requests/:id/reject` carry the link, the ticket or the refusal of a request to the waiting session.
- `GET /signers` answers 200 `{node, authentik, devices}`. `devices` lists `{kid, name, approver, fingerprint}`. The answer is 404 when the node has no sudo: the helper or its `elevate.json` is missing, the node service on Linux does not run as root, or the helper is from before the device signers. The answer is 503 when the helper cannot answer now, for example after a timeout, while `elevate.json` is locked, or while the Windows elevate service restarts. The hub drops a node from later changes only on 404. On 503, and when the node does not answer, it keeps the last answer.
- `POST /devices/apply` takes `{ticket}`, the approved ticket of a device change, at most 16384 characters. The node runs `claude-rc-elevate devices apply <ticket>`. The answer is 200 `{result}` with `applied` or `already`. A final refusal of the ticket by the helper is 200 `{error, refused: true}`: the check of the ticket failed, or the node decided against the change (a newer change of the device was applied, or the node would have no signer). Any other failure is 200 `{error}`, and the hub sends the ticket again later. A ticket that is not a signed token gets 400.

## Push routes

The push routes are under `/api/push` and `/cli/api/push`. They register a device for push notifications. If push is not built in, the hub has no push routes. The role `read` is enough for all routes except `POST /test`, which needs `admin`. Only devices of admins get the messages about SSH and sudo requests.

- `GET /key` answers 200 `{key}`. The `key` is the public VAPID key in base64url text. The browser needs it to subscribe.
- `POST /subscribe` takes `{endpoint, keys: {p256dh, auth}}` and stores the subscription of the caller, with the role of the login. A repeated call for the same endpoint updates the role. The answer is 204.
- A missing field gets 400. An `endpoint` that is not an `https` URL gets 400. An `endpoint` of more than 2048 characters or a key of more than 256 gets 400. A failed save gets 500. Each user can have at most 20 subscriptions.
- `POST /unsubscribe` takes `{endpoint}`. The answer is 204. A subscription that does not exist gets 404.
- `POST /test` has no body. It sends a test notification to each device of the caller, and to no other device. The answer is 200 `{sent, failed}`. `sent` counts the devices that the push services accepted the message for. That does not prove that a device showed it. A device that its push service does not know any more counts as `failed`, and the hub forgets it.
- Each write writes one audit line with the user and the path. The line has no endpoint and no key.

## SSH provisioner routes

This section lists only the routes and fields of the provisioner key. They are under `/api/ssh` and `/cli/api/ssh`. Read [The provisioner key](ssh-delegation.md#the-provisioner-key) for what they mean. A `write` user can read `GET /status`, `GET /targets` and `GET /grants`. Every other route here needs the `admin` role.

### Routes

- `POST /targets/:id/provisioner-key` makes the key. It has no body, like the main key. The answer is 200 `{publicLine, fingerprint}`.
- A key that exists already gets 409. A version 1 hub gets 409 until it moves to the vault.
- A managed target or a `windows` target gets 400.
- `DELETE /targets/:id/provisioner-key` removes the key. The answer is 204, or 404 for no key.
- `GET /targets/:id/provisioner-install` gives the install script, as 200 `{shell: "sh", script}`. A `dropbear` target gets the router version.
- The install route answers 409 for a missing main key or provisioner key. If `local` is off or has no source address, the answer is 409 too.
- If a source address is a pattern, the answer is 409 with "the install script cannot be made". A router also needs an IP address for `local`.
- `POST /targets/:id/provisioner-installed` with `{script}` stores the script path. The answer is 200 with the target.
- For a router, the path must be `/jffs/scripts/claude-rc-provisioner-<id>.sh`. Else the path must end with `/provisioner-<id>.sh`. A wrong path gets 400.
- `POST /targets/:id/reinstall` answers 202 `{maintenance}` with the action `install`.

### Changed routes

- `PATCH /targets/:id` with `nodes`, for a target with a key and a provisioner, answers 202 `{maintenance}` with the action `sources`.
- The new body field `confirm` is a boolean. Else the answer is 400.
- If the new list shares no address with the old list, the answer is 409 without `confirm: true`. This does not hold for `dropbear`.
- For a target with a provisioner, a body with both `state` and `nodes` gets 400.
- `DELETE /targets/:id` for a target with a provisioner answers 202 `{maintenance}` with the action `uninstall`. The target goes to `disabled`.
- With `?cleanup=none`, the answer is 200 with the retire answer and `line: "manual"`. Another value of `cleanup` gets 400.
- `POST /grants/:id/approve` for a maintenance grant ignores `minutes`. For `sources`, the answer is 200 `{...grant, target, pushed, lineUpdated: true}`.
- For `uninstall`, the answer is 200 `{...grant, retired}`. A failed run still retires, with `line: "failed"` and a detail.
- For `install`, the answer is 200 with the grant. A failed `sources` or `install` run gets 502 with the reason.
- If another change runs, the approve answers 409.
- The answer of `PUT /nodes/local` has `staleProvisioners`, a list of target ids. These targets need the repair command.
- `GET /targets/:id/salt` takes `key`, which is `main` or `provisioner`. Another value gets 400.

### Fields

- A target can have `provisionerFingerprint`, `provisionerSource` and `provisionerScript`.
- `GET /status` has `pendingProvisionerRewrap`, a list of target ids. It also has `maintenanceNode`, the id of the host that runs the maintenance, unless the hub has none.
- In `GET /grants`, a maintenance grant has `maintenance`. It holds `action`, `fromNodes`, `toNodes`, `fromSources`, `toSources`, `result`, `detail` and `started`.

### Refusals of a maintenance request

The three routes that answer 202 refuse a request in these cases:

The maintenance node is `local`, or the node that `ssh.maintenance_node` names.

- If the hub runs the maintenance itself and has no client for the node `local`, the answer is 501.
- A hub without a maintenance node, or with one that it does not know, gets 409.
- A second request for the same target gets 409 "a maintenance request waits for this target".
- No provisioner, no `ssh` program on the hub that runs the maintenance itself, or the access of the maintenance node off gets 409.
- A changed source address of the maintenance node, a key that waits for a re-lock, or no pinned host key gets 409.
- A node source address that is not exact gets 409.
