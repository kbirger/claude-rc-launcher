# Sudo approval for sessions: design

Status: draft for the owner's review, 2026-12-02.

## Intent

A session on a node must be able to run one command as root after the owner approves that exact command on the phone. The hub must not be able to run a root command without that approval. The hub carries the request and the answer, but it cannot forge, widen or reuse an approval.

The owner wants this because the hub faces the network and runs many sessions. Today, sudo for a session means a key or a password on the node, or a manual step. The SSH delegation (see `2026-11-23-ssh-delegation-design.md`) moved SSH keys off the nodes, but the hub still holds those keys. For root on a node, the owner wants the approval to come from something that the hub does not control.

## Words used here

- Request: the JSON that names one command. It holds the node, the session user, the run-as user, the folder, the argument list, a random number and an expiry.
- Ticket: the ID token that authentik signs after the owner approves a request. Its `nonce` claim holds the request.
- Helper: `claude-rc-elevate`, a small Go program on each node. Sudo starts it as root. It checks the ticket and then runs the command.
- Sudo application: a separate authentik application, provider and flow, used only for tickets.

## Goals

- One approval runs one command, once. The command that runs is the command that the owner read on the approval page, byte for byte in its argument list.
- The owner approves on the authentik page with a passkey, every time. No approval is cached.
- The hub, the node service and the session cannot make a ticket. A ticket is useless after one run or after its expiry.
- No claude-rc service needs root for this feature. This keeps the way open to run the hub and node services as a normal user later.
- The authentik setup script and the install script can set the feature up, with flags and with an interactive mode.

## Non-goals

- The ticket does not bind the contents of files. If the owner approves `bash ./install.sh`, the command runs with whatever `install.sh` holds when it starts. The owner decided this on 2026-12-02 (argument list only).
- Hardening of claude-rc and authentik is out of scope (owner's decision, 2026-12-02). The known gaps are in "Known limits".
- No rules that allow some commands without approval.
- No Windows node support. Windows has no sudo. The Windows design is in `2026-12-04-windows-sudo-design.md`.
- No change to the SSH delegation.

## Anti-goals

The feature fails, even if it works, when one of these is true:

- The hub can cause a root command without a passkey tap on the authentik page.
- The page shows one command and a different command runs.
- One tap approves more than one command, or one command more than once.
- A ticket for one node, session user or run-as user works for another.

## Constraints from the existing system

- The hub signs in its users through authentik. `scripts/authentik-setup.ts` sets up the web and CLI applications, the role groups and the role mapping. It shows a plan unless it gets `--apply`. It takes flags and environment variables, and `--interactive` asks the questions instead.
- `deploy/install-binary.sh` installs the hub or node binary and the systemd unit. It has no authentik step. It tells the operator to run the setup script.
- A session reaches its node through the control socket in `CLAUDE_RC_SSH_CONTROL` (see `cli/src/sshcmd.ts`). The node forwards to the hub over the signed hub-to-node channel.
- The hub has Web Push for SSH requests (`server/src/ssh/hub/notify.ts`). The text of a push is cleaned of control and bidi characters.
- `CLAUDE.md` says that only Bun is needed. The helper adds Go as a second build toolchain. The owner agreed to Go on 2026-12-02.
- Compiled Bun binaries load `.env` and `bunfig.toml` from the current folder by default. This is one reason that the helper is not a Bun program.

## Approaches considered

1. A passkey ticket on a hub-served page. The browser signs whatever the page asks. A bad hub can show one command and sign another. Rejected.
2. The UI or the agent signs the command, and the UI checks the signature. The hub serves the UI and can drive the agent. Rejected.
3. A fixed approval page at a second address. Rejected by the owner, because the hub can reach and update it on the same machines.
4. `pam_ssh_agent_auth` with the hub as the signer (an earlier idea, tested on 2026-12-02). The hub signs, so the hub is trusted. Rejected for this goal.
5. Authentik shows and signs the request (chosen). The request travels in the OIDC `nonce`. Authentik's own page shows it, and authentik signs the ID token. The test on 2026-12-02 proved the parts in authentik.

For the run step:

- a. The root node service runs the command itself. Rejected, because the owner wants the services off root later.
- b. A sudo approval plugin compares sudo's command with the ticket. Rejected. It needs a C or Python plugin on each node, and the proof depends on how sudo parses the command.
- c. A small root helper that sudo starts (chosen). It runs the command from the ticket itself, so the command that runs is the approved command by construction.

For the helper language, Go was chosen over Bun and Rust. Its standard library has the ES256 check and JSON, so no third-party code runs as root. It gives a small static binary, and it does not load `.env` or other files from the current folder. Go can also replace the helper process with the command (`syscall.Exec`) after it drops to the run-as user. Rust needs third-party crates for P-256 and JSON. Bun is a large runtime, it cannot replace its process, and a compiled Bun binary loads `.env` and `bunfig.toml` from the current folder by default.

## Design

### The request

The helper builds the request, so that one program owns the canonical form and the path rule. The session calls `claude-rc-elevate request -- <argv...>` as its own user, without sudo. The helper then:

1. reads its configuration file (see "Node files"),
2. resolves `argv[0]` to an absolute path with the fixed `PATH` of the configuration, and refuses a name that it cannot find,
3. takes the session user from its own real uid, and the folder from its current folder,
4. adds the run-as user (default `root`), 16 random bytes and an expiry (default 300 seconds, at most 600),
5. writes the request in canonical form and prints it as base64url without padding.

The canonical form is JSON with these keys in this order: `v`, `node`, `user`, `runas`, `cwd`, `argv`, `rand`, `exp`. It has no spaces, and Go's `encoding/json` rules for string escapes apply. `v` is `1`. `exp` is a Unix time in seconds. The total size of the request is at most 5632 bytes (see "Open risks").

### The flow

1. The agent runs `claude-rc sudo [--reason <text>] -- apt-get install -y jq`.
2. `claude-rc sudo` gets the request from the helper and sends it over the control socket. The node passes it to the hub.
3. The hub stores a pending sudo request with an id, and it builds the authorize link of the sudo application: `response_type=code`, `scope=openid`, the hub callback as `redirect_uri`, the id as `state`, and the request as `nonce`. It sends a Web Push to the owner, and it returns the link to the session. `claude-rc sudo` prints the link and waits.
4. The owner opens the link from the push, from the list "Sudo requests" on the web page, or from the session output. Authentik shows the request and asks for the passkey. The owner can also deny the request from the push or the list.
5. Authentik redirects to the hub callback. The hub exchanges the code for the ID token with the client secret of the sudo application, and it hands the token to the waiting node and session.
6. `claude-rc sudo` runs `sudo -n /usr/local/libexec/claude-rc-elevate run <token>`.
7. The helper checks the ticket (next section). Then it replaces itself with the command.

The helper replaces itself with the command, so it adds no process of its own. Sudo stays the root parent of the command until the command ends, as with any sudo command. A test with sudo 1.9.15 on Ubuntu 24.04 showed this process tree. The exit code of the command reaches the session through sudo. A pending request ends at its expiry, when the owner refuses, or when the session ends.

### The checks in the helper

`run` refuses the ticket unless every check passes. It checks in this order and stops at the first failure:

1. The JWT header says `ES256` and names a key id that is in the pinned key list. Any other algorithm fails.
2. The signature is valid for that pinned key.
3. `iss` equals the configured issuer, and `aud` is the configured client id, or a list that holds only that id.
4. The token `exp` is in the future. A clock skew of 30 seconds is allowed.
5. `sub` is in the configured list of approvers.
6. The `nonce` decodes from base64url to a request. Written again in canonical form, the request gives the same bytes. This refuses a duplicate key, an unknown key, a changed key order and extra spaces.
7. `v` is `1`. `node` equals the configured node name. `user` equals the user that sudo names in `SUDO_USER`, and the uid of that user equals `SUDO_UID`. `runas` is in the configured list of run-as users.
8. The request `exp` is in the future and at most 600 seconds after the token `iat`.
9. `argv[0]` is an absolute path to an executable file. `cwd` is an absolute path to an existing folder.
10. `rand` is not in the list of used numbers. The helper adds it to the list under a file lock, before it runs anything.

Then the helper writes one audit line to syslog (facility `authpriv`). It holds the approver, the session user, the run-as user, the folder, the argument list as JSON and `rand`. It sets the groups, the gid and the uid of the run-as user, changes to the folder and sets a fixed environment: `PATH` from the configuration, `HOME`, `USER`, `LOGNAME` and `SHELL` of the run-as user, and `TERM` if sudo kept it. Then it calls `syscall.Exec`.

The helper never reads a command from anywhere except the signed `nonce`.

### Node files

The node install writes these files. All belong to root.

- `/usr/local/libexec/claude-rc-elevate`, mode 755.
- `/etc/claude-rc/elevate.json`, mode 644. It holds the node name, the issuer, the client id, the pinned public keys (JWK, with key id), the approvers, the allowed run-as users and the fixed `PATH`. It holds no secret.
- `/var/lib/claude-rc-elevate/`, mode 700, with the list of used numbers. The helper removes entries after their expiry.
- `/etc/sudoers.d/claude-rc-elevate`, mode 440, with one line for each session user: `<user> ALL=(root) NOPASSWD: /usr/local/libexec/claude-rc-elevate run *`. The install checks the file with `visudo -cf` before it moves it into place.

The `request` mode needs no sudo, so the sudoers line allows only `run`.

### Hub parts

- A sudo feature folder in `server/src/` with a service for pending requests, the authorize link, the callback and the code exchange.
- A callback route, for example `/sudo/callback`. The route needs no hub login, because authentik sends the browser to it. It accepts a code only for a pending request whose `state` it knows.
- Configuration: the authentik issuer, the client id and a secret file for the sudo application, in the hub configuration.
- A Web Push message "Sudo approval requested" with the node, the session and the cleaned reason. Open goes to the authentik page. Deny refuses the request, as Deny does for an SSH request. The message does not show the command, because the hub text is not trusted. The authentik page is the only place to read the command.
- A list "Sudo requests" on the web page, next to the pending SSH requests. Each row shows the node, the session, the cleaned reason and the time left. Open goes to the authentik page of the request. Deny refuses it. The list exists so that a missed or dismissed push does not lose a request. Only the admin role sees the list and can deny.
- Deny ends the pending request on the hub. The node ends the wait, and `claude-rc sudo` stops with the message that the owner refused. A hub can refuse a request, but it can never grant one, so Deny needs no authentik step.

### Authentik setup script

`scripts/authentik-setup.ts` gets a sudo part. It runs only when the operator asks for it.

- Flag `--sudo` and environment variable `CLAUDERC_SUDO=1` turn it on. Flag `--sudo-slug` (default `claude-rc-sudo`) names the application.
- With `--interactive`, the script asks "Set up sudo approval for sessions? [y/N]" after the existing questions. If the answer is yes, it asks for the slug.
- The part follows the existing rules: a plan without `--apply`, and only changes that differ on a second run.

The part creates or checks these objects:

1. A dedicated ES256 signing key for the sudo provider.
2. An authenticator validation stage: WebAuthn only, user verification required, `last_auth_threshold` `seconds=0`, `not_configured_action` deny.
3. Two prompt fields. The first is a `static` field whose value is an expression that shows the decoded request. It escapes every value with `html.escape`, and it shows the argument list as JSON with non-ASCII characters escaped. The second is a `text` field named `sudo_check`, whose value is a short fingerprint of the nonce that the page showed. It must stay a field that the browser sends back. It must never be `hidden`, `static` or read-only, because authentik fills those again from the current plan before the check runs.
4. An expression policy as the validation policy of the prompt stage. It reads the nonce from the flow plan in the session, checks the request fields and expiry, and compares the `sudo_check` value with the fingerprint of the current nonce. On a mismatch, it marks the flow plan as refused and sets `session.modified`. The two field expressions and the policy treat a refused plan as invalid. This is a requirement: without the mark, authentik shows the page again with the swapped request and a working Continue button, so one more click and one tap would approve it. With the mark, the owner must open a new link. The test proved both behaviors.
5. A prompt stage with the two fields and the policy.
6. An authorization flow with the prompt stage (order 10) and the validation stage (order 20).
7. A confidential OAuth2 provider. Its grant types are exactly `authorization_code`. An empty list fails with `The request is otherwise malformed`, and refresh tokens and other grants stay off. Its `sub_mode` is `user_username`, so that `sub` holds the authentik username that the helper compares with its approvers. Other settings: the hub callback as the only redirect (strict match), the dedicated signing key, the `openid` scope mapping, a code life of one minute and a short token life.
8. The sudo application, with access for the admin role group only.

The expressions of the policy and the fields live as Python files in `scripts/authentik/sudo/`, so that tests can read them and the script can compare them on a second run. The versions that passed the test are in `2026-12-02-sudo-approval-spike/expressions/`, next to this file.

The sudo part needs an API token of an authentik admin, as the rest of the script does. A token with a narrow role is not enough: the part creates a certificate key pair, stages, prompt fields, an expression policy, a flow, flow and policy bindings, an OAuth2 provider and an application. When authentik answers 403, the script names the object that it could not create and says that the token needs admin rights. On 2026-12-02, a writer token on the live authentik got 403 for the first prompt field.

The check of the request must not use a flow policy or a policy on a stage binding. Authentik caches those results for each session and user, and it ignores the request (`policies/process.py`, `cache_key`). Only prompt validation policies and prompt expressions run without a cache. The test files are in `2026-12-02-sudo-approval-spike/`, next to this file.

After `--apply`, the script prints the issuer, the client id, the key id and the public key as JWK, and the SHA-256 fingerprint of the public key. With `--write-hub-config`, it also writes the hub keys of the sudo application and the secret file `sudo-client.secret` (mode 600).

### Install script

`deploy/install-binary.sh` gets flags for authentik and an interactive mode.

For a hub (`--service`):

- `--authentik-url <url>`, `--public-url <url>`, `--admin-user <name>` and `--sudo` pass their values to the setup script. The API token comes only from the environment variable `AUTHENTIK_TOKEN`, so it never shows in the process list.
- With these flags, the install runs the setup with `--apply` and `--write-hub-config` on the configuration folder, before the readiness check.
- `--interactive` asks whether to set up authentik now. If yes, it asks for the authentik address, the hub address and the admin user, asks for the token without echo, and asks whether to set up sudo approval. Without a terminal, `--interactive` stops with an error.
- If the hub host also runs sessions, `--sudo` also installs the node files on the hub host.

For the node files, the repository already has a pattern: the sshd drop-in is a subcommand of the launcher binary (`claude-rc-launcher sshd-dropin install`), and both `install-binary.sh` and `claude-rc node setup` call it. The node files follow the same pattern:

- A subcommand `claude-rc-launcher elevate install|remove|status` writes, removes or checks the helper, `elevate.json`, the state folder and the sudoers file. It takes the helper binary from the release assets and checks it against `SHA256SUMS`, as an update does.
- `install-binary.sh --service --node --sudo` and `claude-rc node setup --sudo` both call it. `install-binary.sh --service --sudo` on a hub calls it too, for the sessions on the hub host.
- `--sudo-issuer <url>` and `--sudo-client-id <id>` name the sudo application. `--sudo-user <name>` (repeatable) names the session users. `--sudo-approver <name>` (repeatable) names the authentik users who can approve.
- The node gets the public key from authentik directly over HTTPS, not from the hub. The command prints the SHA-256 fingerprint, and the operator confirms it against the fingerprint that the setup script printed. `--sudo-key-fingerprint <sha256>` replaces the question in a script run. `--sudo-key-file <path>` takes the key from a file instead.
- `--interactive` asks for the same values, in `install-binary.sh` and in `claude-rc node setup`.
- A node that exists already uses `claude-rc-launcher elevate install` directly.

The setup script is a Bun script today, and a host with a release binary has no Bun. So the setup code must run on such a host. The author's call is a subcommand of the hub binary, `claude-rc-launcher authentik-setup`, with the same flags. `scripts/authentik-setup.ts` stays as the entry point for a checkout.

### Build and release

- The helper lives in its own Go module, `elevate/`, with a committed `go.mod` that pins the Go version. It uses only the standard library.
- CI builds `linux/amd64` and `linux/arm64` with `CGO_ENABLED=0`, runs `go vet` and `go test`, and adds the binaries to the release assets and to `SHA256SUMS`.
- `CLAUDE.md` and `docs/development.md` say that Go is needed to build the helper.

### The agent skill

A skill `sudo-access`, deployed like `ssh-access`, tells the agent:

- to use `claude-rc sudo -- <command>` and never plain `sudo`,
- that the owner approves each command on the phone, and that the command waits until then,
- to give the full command at once, because a pipe or a shell line needs `bash -c` and the owner sees it as such,
- what each refusal message means.

### Audit

Three records exist for each approved command:

- the authentik event `authorize_application`, which holds the nonce in its arguments,
- the syslog line of the helper on the node,
- the hub log of the pending request and its end.

A root user on a node can change the local syslog. Shipping the log to a separate server is out of scope.

### Tests

- Go: one test file of vectors, shared with the TypeScript tests, in the way `server/src/ssh/provisioner.vectors.json` is shared. Cases: a valid ticket, a wrong algorithm, an unknown key id, a bad signature, a wrong issuer, audience, node, user, uid or run-as user, an expired token, an expired request, non-canonical JSON (duplicate key, unknown key, other key order, spaces), a relative program path, a used random number, and a missing approver.
- Go: the run step in a test that runs as a normal user and checks the argument list, the folder and the environment of the started process. The uid switch is tested only where the test runs as root.
- TypeScript: the CLI command, the node and hub routes, the callback, and the setup script part with a fake fetch, as the existing setup tests do.
- An end-to-end script against an authentik in Docker with a virtual passkey. It runs by hand or in a separate CI job. Start from `2026-12-02-sudo-approval-spike/harness/`. It must cover these cases: a valid request, a second request in the same browser session (a new passkey assertion), a garbage nonce right after a valid request in the same session (the policy cache regression), an expired request, `prompt=none`, a command with HTML in it, the two-tab swap with two clicks on Continue, and a swap while the passkey answer is on its way. It must also check the ticket with the Go helper, not only with a test verifier. It runs under Bun, like the rest of the project. The spike ran it with Node by mistake.

## Known limits

- The hub can still start a session as root on a node whose service runs as root, and it can pick an old release for a remote update. Until those are closed, a compromised hub has other ways to root. Out of scope, by the owner's decision.
- On `aihub`, authentik runs next to the hub, and an authentik writer token is on that machine. A compromised hub there can control authentik. Out of scope.
- The ID token shows `amr: ["pwd"]` also after the passkey stage. The helper cannot see from the ticket that a passkey was used. It relies on the flow in authentik.
- When a passkey answer fails, the authentik page asks again by itself. On a phone, this can become a stream of prompts. This needs a check on a real phone.
- File contents are not bound (see "Non-goals").
- A program path that the session user can write is allowed. The page shows the path, and the owner decides.

## Calls made by the author (not yet agreed)

- The helper builds the request (`request` mode), so the canonical form and the path rule exist only in Go.
- The ticket goes to the helper as an argument, so sudo's own log also records it. The ticket is single-use, so the log entry gives nobody access.
- The hub exchanges the code with a client secret. A public client with PKCE would also work. The secret keeps the code useless to anyone who sees the redirect.
- The push links to the authentik page, and it does not show the command.
- The run-as list defaults to `root` only.
- Request expiry: 300 seconds by default, at most 600.
- The setup code becomes a subcommand of the hub binary, so the install script can run it without Bun.
- The node files come from a launcher subcommand, `claude-rc-launcher elevate install`, in the same way as the sshd drop-in. `claude-rc node setup` and `install-binary.sh` both call it.
- The list "Sudo requests" sits next to the pending SSH requests, and only the admin role sees it. The owner asked for the list on 2026-12-02. Its place on the page is the author's call.
- The node takes the public key from authentik over HTTPS and asks the operator to confirm the fingerprint.

## Left to the builder

- The names of the routes, the configuration keys and the hub messages.
- The control socket message names. The socket is named for SSH today. A rename is the builder's choice.
- How the hub ends a pending request when the session ends.
- The format of the used-number list.
- The length of the fingerprint in `sudo_check`.

## Open risks

- A real phone and passkey were not tested.
- A long command makes a long URL. A test on 2026-12-02 settled the limit at 5632 bytes. Authentik 2026.8.4 accepts the authorization request only by GET (no POST, no PAR, no request objects). An owner who is not signed in yet gets a login redirect that carries the query twice, and Django refuses a redirect of more than 16384 characters. That allowed about 5900 bytes of request. `claude-rc sudo --script` puts a script into `bash -c`, and the page shows it as numbered lines. A design for longer scripts (a hash in the nonce, the script fetched and checked by authentik) is not built.
- Authentik can change how it caches policies or fills prompt fields in a later version. The end-to-end script must run after each authentik update.
