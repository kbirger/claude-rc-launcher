# Security

Read this page before you expose the hub. A `write` or `admin` login can run Claude Code, and so any command, as the run-as user on the hub and on every node. A `read` login cannot start anything.

## What a login gives

The launcher usually runs as root, because it writes unit files to `/etc/systemd/system`. So a `write` login gives command execution as the configured `instance.service_user` on every host. Only an `admin` can start an instance as a user other than `instance.service_user`. The default `instance.service_user` is `root`. With that default, a `write` user already runs Claude as root. Set a non-root `instance.service_user` where you can. Read [Roles](authentication.md#roles).

## User security model

The identity provider proves who a person is. The hub decides what the person can do:

1. The IdP decides who can sign in. Bind the application to the intended users or groups.
2. One claim in the token sets the role: `read`, `write` or `admin`. The hub checks the role on every route of the web UI and of the CLI.
3. A browser session is a signed cookie. A CLI login is an ID token, checked on every request.
4. In `proxy-jwt` mode a proxy logs the user in. The hub still checks the signature of the JWT, and never trusts a plain header.

Read [Authentication](authentication.md) for the setup.

## Hub and node security model

The hub is the only component that talks to the IdP. A node trusts the hub and nothing else. The hub does not send a reusable credential to a node. It signs a proof for each request.

![The hub signs each request to a node](images/auth/hub-to-node.svg)

These are the rules:

- The hub has one Ed25519 key pair. It makes the key on its first start and keeps the private key in `<state_dir>/hub-key.pem` with mode 600.
- A node trusts the public key of the hub, in a `[[node_auth.hub_key]]` row of its configuration.
- Each request carries `Authorization: Hub-Proof <jwt>`. The proof is valid for 30 seconds. It is bound to one node, one method, one path and one body, and to the fingerprint of the node certificate.
- The node checks the signature, the certificate fingerprint, the method, the path, the body and the time. It rejects a proof that it saw before.
- The proof carries the user (its stable subject and a readable name) and the role that the hub acts for. The node writes both to its audit log. When the hub sets `user_auth.run_as_claim`, the proof also carries the accounts that the person may run sessions as.
- The hub pins the certificate of each node, and checks the host name against it. TLS between the hub and a node is mandatory.
- A node enforces its own `instance.roots` and `instance.allowed_run_as`, whatever the hub asks. Read [Run-as policy](configuration.md#run-as-policy).

The consequences:

- A server that receives a proof cannot use it at any other node.
- Only the hub private key can impersonate the hub to a node. Only the node private key can impersonate a node to the hub.
- The hub has no account at the IdP for the nodes. To cut the hub off from a node, remove the hub key from that node.
- Anyone who holds the hub private key can forge proofs for every node that trusts the key. This stays true until you replace the `hub_key` row on each node. Read [Rotating the hub key](multi-host.md#rotating-the-hub-key).
- Such a forger can claim to be any person, so the run-as list of a person does not limit it. The ceiling of each node, `instance.allowed_run_as`, still does: a node whose ceiling leaves out `root` starts no root session for anyone, and installs no SSH key for `root`.
- A [single-user node](install.md#single-user-node) runs as one ordinary account. A forger, a bug in the node or a compromised session gets that account on that node, not root. Its sessions run as the node's own account, so they can read the node's TLS key and config and change its binary. That gives no reach beyond the account and the node's own entry on the hub, which already treats what a node sends as the node's word. Sudo approval still runs one approved command as root, as on any node.
- A hub with sessions must not run in user scope: its sessions would read `hub-key.pem` and could then sign requests to every node.
- A hub without sessions can run in an account of its own. Then no session shares an account with the hub key, and a bug in the hub gives that account, not root. Someone who takes over the hub can still send signed requests to every node, within the ceiling of each node. Read [Hub in its own account](install.md#hub-in-its-own-account).

A shared secret is the weaker second method for a node. It is long-lived and symmetric, with no revocation and no audit. Use one secret for each node.

## SSH delegation

SSH delegation lets a session use an SSH key that the hub holds. Read [SSH delegation](ssh-delegation.md) for the setup. These are the security rules:

- The hub makes one Ed25519 key for each target. The private key never leaves the hub process. A node stores no key and no secret that opens one. The host `local` is an exception: read the limits below.
- The hub stores the keys in a vault, `<state_dir>/ssh/vault.json`, with mode 600. Each key is sealed to the public half of one X25519 vault key. So the hub can make a new key without an unlock, but it cannot open one.
- The private half of the vault key is sealed once for each unlock method. An unlock method is a passkey with the PRF extension, one passphrase, or the phone app (a random 32 byte secret that the app keeps behind the phone's lock; its own HKDF info keeps a passkey secret from opening it). A vault has at most 10 methods. Any one of them opens every key, so one passkey tap approves a grant on any target.
- A recovery code, which the hub does not keep, opens one more copy of the vault key. A recovery with the code makes one new unlock method, removes all the others, and ends every active grant. Without the code, the only way is to delete the SSH folder and add the targets again.
- Adding a method needs the unlock of a method that exists. Removing a method needs the unlock of another method, and the last method cannot go. Each change writes one audit line with the name of the method, never a secret.
- A removed method no longer has a copy of the vault key in `vault.json`. A backup of an older `vault.json` still has that copy. If a lost phone or a known passphrase could meet such a backup, rotate the vault: `POST /api/ssh/unlock/rotate` makes a new vault key and seals every key to it. Only the method that unlocks it and the recovery code are kept. The web UI has no button for it. Read [Unlock methods](api.md#unlock-methods).
- A hub from before the vault keeps its keys in `keys.json`, where each key had its own unlock. It opens those keys for grants, but it makes no new key until the owner moves it to the vault. The move needs the old passkey, the old passphrase, or the recovery code. The recovery code stays the same, and `keys.json` is kept as `keys.v1.json`. Delete that file once the move works, because the old unlock still opens it.
- A newer release can add unlock methods of a new type, such as a phone app. An older hub keeps such a method in `vault.json` unchanged and counts it toward the limit of 10, but it never opens the vault with it. The owner can remove it. The hub refuses to set up a vault that has methods, so going back to an older release never wipes the keys. A rotation or a recovery drops the methods that the hub does not know.
- Only an `admin` can set up SSH access, add a target, approve a grant, unlock a key or revoke a grant. A `write` user can list the status, the targets and the grants. A `write` user can also turn on Allow SSH requests for an instance, because that is an instance option.
- Every grant needs a new unlock. The hub holds a key in memory only while a grant is active. A stolen login cannot approve a grant, because the approval needs the unlock too.
- A grant lasts 60 minutes by default and 480 minutes at most. A grant cannot be extended. A hub restart ends all grants.
- The hub signs only an SSH login for the account of the target, with the key of the grant. This holds for every grant. A session cannot use a grant to sign a file or a Git commit.
- The hub pins the SSH host key of each target. A session cannot be sent to another machine. A new host key that replaces another one ends the grants of the target.
- For a grant that an SSH connection started, the hub also checks the host binding of OpenSSH. It proves that the connection goes to the pinned host. Such a signature works only for that one connection. The agent on the node refuses a forwarded agent connection.
- The line in `authorized_keys` limits the key to the source addresses of the allowed nodes. It also turns off forwarding. A Dropbear router is an exception. Read [The provisioner key](#the-provisioner-key).
- When a session asks for SSH access, the hub sends a push message to each stored device of an admin. The message holds the target id and the instance name. For `claude-rc ssh request`, it also holds the minutes and the reason, cut to 120 characters. It never holds a key, a passphrase or a grant secret. A test grant sends nothing.
- Any signed-in user can register a device. The hub stores the role of the login with the device, and only devices with the role `admin` get the messages about SSH and sudo requests. No message goes to other roles yet. A device that was registered before the hub stored roles counts as `admin`, because only an admin could register one.
- The stored role changes when the device is registered again, which the app does each time it opens. So a person who loses the admin role keeps getting messages on a device until they open the app there with a new login, or turn the switch off, or the push service drops the device. To stop it at once, stop the hub, delete the file `<state_dir>/push/subscriptions.json`, and start the hub. A running hub writes the file again from its memory. The delete removes the devices of all users. Each device comes back when its user opens the app on it.
- The hub keeps at most 20 devices for each user. The oldest device drops first. If an endpoint is registered again, it moves to the latest person.
- The hub writes one audit line for each step of a grant. A signature line holds the key fingerprint and never the signed data.

These limits remain:

- A grant gives the full power of the account on the target. A target cannot limit it to read-only.
- A root session on a node can use the socket of a grant while the grant is active.
- Sessions on the own host of the hub (the host `local`) run with the trust of the hub. During an active grant, a root session there can read the open key from the memory of the hub and read the unlock in transit. It can also read `vault.json` and `hub-key.pem`. If you allow requests from instances of `local`, you give up the "cannot copy the key" guarantee for root sessions there. On a separate node the guarantee holds.
- One account on a node is one trust zone. A session can use the socket of another instance of the same account, and so its open grants.
- A request that an SSH connection started has no reason. The approval page shows "Started by an SSH connection." If you do not expect the connection, deny it.
- There is no limit on the number of requests. A session that runs `ssh` in a loop can send you many.
- On a Linux node, the node adds one `Include` line to `~/.ssh/config` of its account. It checks each new file with `ssh -G` before it uses it. Set `install_ssh_config = false` to turn this off. Read [Access on the first connection](ssh-delegation.md#access-on-the-first-connection).
- If an SSH connection is open when a grant ends, it keeps working.
- The instance name on a request is a claim of the node, not proof.
- The hub is a larger target, because it holds the keys. Keep `<state_dir>/ssh` in your backup, and protect it like `hub-key.pem`.

### The sshd drop-in

An sshd drop-in is a file in `/etc/ssh/sshd_config.d` that sshd reads as a part of its configuration. The installers and the command `claude-rc node sshd install` write one drop-in as root: `/etc/ssh/sshd_config.d/49-claude-rc.conf`. It makes sshd read the key file `~/.ssh/authorized_keys.claude-rc`. Read [SSH delegation](ssh-delegation.md#way-1-the-dedicated-key-file).

These rules limit what the write can change:

- The file holds a marker comment and one `AuthorizedKeysFile` line. The marker comment is the first line, and it shows that the launcher manages the file.
- The line repeats every file of the list that sshd used before. It adds `.ssh/authorized_keys.claude-rc` and drops no file.
- The command writes a temporary file and renames it over the drop-in path. The file has mode 644 and the owner root.
- The command refuses a symbolic link at the drop-in path and at the folder `sshd_config.d`.
- After the write, `sshd -t` must pass, and `sshd -T` must show the new file. If a check fails, the command puts back the old file or removes the new one.
- The command changes or removes only a file that starts with the marker comment. A hand-made file with the same name stays as it is.
- The node service and the hub never write to `/etc/ssh`. At start and before it installs a key line, a node whose service runs as root only reads the list with `sshd -T`.

These limits remain:

- The key file belongs to the account. A process of that account can add a key to it, as with `authorized_keys`. The key file protects the line against a job that rewrites `authorized_keys`. It does not protect the line against the account.
- The `from=` part of the line limits where a key works. A root user of the machine can change any file.
- On a shared machine, the root-owned folder of Way 2 is the stronger choice. The account cannot change a line in that folder. Read [Way 2](ssh-delegation.md#way-2-a-root-owned-folder).
- sshd prints the list without quotes. So the install cannot repeat a path that has a space. On such a machine, write the drop-in by hand.
- The drop-in repeats the `AuthorizedKeysFile` list of the install day, and sshd uses the first value. While the drop-in exists, a later change of that list in another sshd file has no effect. After such a change, run `sudo claude-rc node sshd remove` and then `sudo claude-rc node sshd install`.

An old node does not know key files. It writes the line into `authorized_keys`, and the hub refuses the install. The hub then asks the same node to remove that line. The hub tries this one time. If it fails, the error tells the admin to remove the line by hand. Until the admin does so, the line keeps its `from=` list. A later change of the nodes and a retire change only the key file of the target. So an address of a removed node still matches the old line.

### The provisioner key

An external target can have a provisioner key. Read [The provisioner key](ssh-delegation.md#the-provisioner-key) for how it works. This section gives the threat model.

The hub stores the provisioner key like the main key: it is sealed to the vault. Any unlock method opens it, as it opens the main key. The hub holds the provisioner key in memory only during a maintenance grant. The recovery code opens it through the vault too.

A maintenance grant is a grant that runs one action with the provisioner key. These rules hold for it:

- It needs a new unlock, from an `admin`. A stolen login cannot approve it.
- It lasts 1 minute and ends after its one run. The hub caps the signatures of the grant to the planned runs.
- A session can never create one, and it never opens the main key.
- It runs through one host, the maintenance node: `local`, or the node that `ssh.maintenance_node` names. The provisioner line allows the source address of that host only.
- The approval sheet names the target, the action and the change before you unlock.
- Each step writes an audit line that starts with `audit ssh maintenance`. No line holds a key, a signature, an unlock or the full output of the script.
- The push message holds the target id and a short text. It holds no address and no key.

A thief with the provisioner key and the source address of the maintenance node can do these things:

- Switch the main line on and off. Off is a denial of service. On puts back a line that you approved earlier.
- Change the `from=` list of the main line with `sources <list>`. The list holds up to 200 exact addresses or host names. The thief chooses them, so the thief can let the main key in from an address that the thief controls. The thief still needs the main private key to log in.
- Run `uninstall`. This removes both lines and is a denial of service.

It cannot add a key, read a file, open a terminal or forward a port. The flags `restrict` and `command=` stop that. The `from=` part stops a use from any other address.

The provisioner takes exact addresses and host names only. It refuses the wildcards `*` and `?` and a CIDR range. This rule is stricter than the rule for the main line, which allows patterns. So a target with a provisioner needs exact source addresses on all of its nodes. Else the hub refuses the install and each maintenance request with 409.

A root session on the host of the hub can use the socket of a maintenance grant for its one minute. This is the known limit of the host `local`. The session can then run any of the five commands. The short window and the audit lines limit the harm. The same holds for each session on a single-user node that is the maintenance node: the sessions share the account of the node, so they do not need root for it. The cap on the signatures still holds.

A bug in the script can expose the account, because the script runs as the account. These parts carry the risk:

- The parse of the command that the caller sends. The script uses `case` patterns and quoted variables only, and it never uses `eval`.
- The write of the key file. A wrong edit can drop other keys. Before each write, a check counts the two known lines. The same check compares all other lines with the old file and stops the write on a difference.
- A link attack. The script refuses a symbolic link at the folder, the key file and the state file.
- The script file itself. Anyone who can write it runs code as the account. Its folder has mode 700.

A job that rewrites `authorized_keys` removes the provisioner line too. The provisioner then stops working until you run the repair command with your own key. A dedicated account avoids this problem.

The field `detail` of a failed maintenance grant holds one line of text from the target. A hostile target controls that text. A `write` user can list grants, so a hostile target can show that user one line of text. The page shows it as plain text.

The hub is a larger target, because it holds two keys for each external target. Both are encrypted at rest. Keep `<state_dir>/ssh` in your backup, and protect it like `hub-key.pem`.

#### The router

Dropbear has no `from=` flag, so no key line on a router has one. This holds for the main line and for the provisioner line. The router does not limit the main key or the provisioner key by address.

- The approval of each grant is the only control for the main key on a router. A stolen main key logs in from any address, until you retire the target.
- The provisioner script checks the client address itself. It reads `SSH_CONNECTION`, which Dropbear sets. A client cannot change it, because Dropbear ignores the environment request of a client. The manual test checks this on a real router.
- The script check does not help against a thief who runs from the host `local`.

The router version is not yet tested on a real router. Read [Manual test of the router version](ssh-delegation.md#manual-test-of-the-router-version).

## Sudo approval

Sudo approval lets a session on a node run one command as root, or as `SYSTEM` on a Windows node. The owner must approve that exact command, with a passkey on the authentik page or with a device key on a phone. Read [Sudo approval](sudo-approval.md) for the setup, the use and the design.

The guarantee:

- One approval runs one command, once. The command that runs is the command that the owner read on the approval page. This holds for the argument list, byte for byte.
- A signer that the node trusts signs the approval: authentik, or a device. The hub signs nothing. The hub carries the request and the answer. It cannot forge, widen or reuse an approval.
- Each approval needs a new passkey tap or a new signature of the device. No approval is cached.
- A ticket works only for one node, one session user and one run-as user. It is useless after one run or after its expiry.
- The helper on the node checks the signature against a public key that is pinned in `elevate.json`. The authentik key comes from authentik directly, and the operator confirms its fingerprint at the install. A device key comes from the owner at the install, with its full fingerprint, or from a device change that a trusted signer approved.
- On Linux, the sudoers file allows only `claude-rc-elevate run *` for the listed session users. The `request` mode needs no sudo. A command runs without a root claude-rc service. The node service needs root only to apply a device change and to read the signer list.
- On Windows, the service `claude-rc-elevate` runs as `LocalSystem`. It runs a command only for the session account of `elevate.json`, and it finds the account from the pipe, not from the request.

### Who the node trusts

Each node trusts only the signers in its own `elevate.json`: the authentik key, the device keys, or both. Only root (or an administrator on Windows) can write the file. The hub never decides which signer a node accepts. A changed hub therefore cannot move a node to a weaker signer.

The first device of a node comes from the owner at the install, never from the hub alone. A node that has authentik can also get its first device through a device change that the owner approves on the authentik page. There is no trust on first use through the hub. A later device comes through a device change. A signer that the node already trusts must approve it, and the approval names the device, its fingerprint and the nodes. The helper on the node checks the change and writes `elevate.json` itself.

A device change (request version 3) lives up to 24 hours, so an offline node can get it later. The authentik ID token ends after 5 minutes. For version 3 only, the helper skips the end time of the token. It checks instead that the token `iat` is at most 24 hours ago (with 30 seconds of skew) and that the request `exp` is in the future and at most 24 hours after `iat`. The authentik page refuses a change with a longer life. A sudo ticket (version 1 or 2) keeps every check. A copy of a change token can only deliver the same approved change, and each node applies it once. The node also refuses a change of a device that is not newer than the last change of that device that it applied, so an old add cannot undo a later removal.

### What the hub can do with device changes

The hub carries each change, so it can:

- Carry an approved change to a node, as intended.
- Delay a change, up to its end time of 24 hours.
- Hold back a removal from a node. The removed device then keeps working on that node.
- Show a removal as applied on a node that never got it, because the node reports its device list through the hub.

The hub cannot add a signer to a node without an approval of a trusted signer, and it cannot change a change after the approval. The last two points do harm only when a device is lost too, so they need two failures at once: a lost device and a compromised hub. This is known behavior. After a lost phone, if the hub can be compromised, remove the phone on each node by hand with `claude-rc-elevate devices remove <kid>`. Read [A lost phone](sudo-approval.md#a-lost-phone).

A node with devices only has no authentik to fall back on. If every phone of such a node is lost, run the install step again on the node, as root, with the key of a new phone.

`scripts/dev/sudo-device-sign.ts` is a software signer for tests. Its key is in a file, so it gives none of the hardware proof of a phone: no secure hardware and no biometric check. Anyone who can read the file can approve. Do not pin such a key on a node that you use.

### Limits of sudo approval

These limits remain:

- The hub can still start a session as root on a node whose service runs as root and that has no `instance.allowed_run_as`, or whose list (or whose root `service_user`) allows it. It can also pick an old release for a remote update. Until those are closed, a compromised hub has other ways to root.
- On a host where authentik runs next to the hub, an authentik writer token is on that machine. A compromised hub there can control authentik.
- The ID token shows `amr: ["pwd"]` also after the passkey stage. The helper cannot see from the ticket that a passkey was used. It relies on the flow in authentik.
- A device ticket proves only that the pinned key signed it. The helper cannot see whether the key is in secure hardware, or whether the device checked the owner first. The owner checks the device at the install, with its fingerprint.
- When a passkey answer fails, the authentik page asks again by itself. On a phone, this can become a stream of prompts.
- The ticket does not bind the contents of files. If the owner approves `bash ./install.sh`, the command runs with whatever `install.sh` holds when it starts. `claude-rc sudo --script <file>` avoids this: it puts the whole script into the request, the page shows it as numbered lines, and the node runs that text.
- A request can be at most 5632 bytes, because it travels in the address of the authentik page. A device ticket does not use that address, but the helper builds the request with the same limit. Authentik 2026.8.4 accepts the authorization request only by GET. A longer job must be split into steps that the owner approves one by one.
- The audit line holds an argument of more than 256 bytes as its SHA-256 and its size, not as text. The approval page shows the same SHA-256 under the argument.
- The helper refuses a program or a folder that another user can write. On Linux, root must own the program, the folder and every folder above them. On Windows, `SYSTEM`, Administrators or TrustedInstaller must own the program. A program that is safe by this rule can still do harm with the arguments of the request. The page shows them, and the owner decides.
- A root user on a node can change the local syslog, so the audit line of the helper is not proof against root. On Windows, an administrator can clear the Application log.
- On a Windows node, all sessions run as one account. A session can read the token of another instance and ask in its name. So the instance name on the Access requests page and in the push message is a claim, not proof.
- On a Windows node, a process that can read `elevate.json`, such as a session, can delay a device change, also the removal of a lost phone, while it holds the file open. The helper tries the save again for 5 seconds. After that the node answers an error that may pass, the ticket stays unused, and the hub sends it again every minute until the change ends. To be sure, remove a lost phone by hand on such a node.
- A user from LDAP or sssd cannot be a session user or a run-as user, because the helper reads `/etc/passwd` and `/etc/group` only.

## Phone app

The Android app approves SSH grants and sudo commands with keys that it makes in the phone's Keystore. Read [Android app](android-app.md) for the setup. These are the security rules:

- The app's keys never leave the phone. On a phone with StrongBox they live in that chip, otherwise in the phone's secure hardware. Each signature and each use of the vault secret needs the phone's screen lock: a fingerprint, the face, or the device PIN.
- The phone joins the vault as one unlock method: a random 32-byte secret that the app keeps under a Keystore key. The owner confirms the join on the web, under SSH access, Unlock methods, with the code that the phone shows. On each approval the app sends the secret to the hub, which opens the vault with it for that one grant. So the hub sees the secret, as it sees a passphrase.
- For sudo, the phone is a device signer: its public key is pinned on each node, like any device. The app decodes the request itself and shows the node, the user, the run-as user and the command before it signs. It never signs a request that it cannot decode, and it never approves the add of its own key.
- The app logs in through the hub and holds a hub session and the provider's refresh token. Each call to `/cli/api` carries a proof that the phone key signs, so a copied session does not work without the phone. Read [Phone app login](authentication.md#phone-app-login).
- The app shows only the hub that it was set up for, and its bridge to the phone's keys answers only that hub's own pages.
- Notifications come through Google's push service (FCM) with the web push encryption. Google sees when a message arrives and its size, never its content. A message never holds a command or a key.
- The release APK is signed with the project's release key. Install it only from the project's GitHub releases, and check it against `SHA256SUMS`.

These limits remain:

- A phone that is unlocked and in another person's hands can approve, since the device PIN is enough.
- Remove a lost phone twice: its unlock method under SSH access, Unlock methods, and its sudo device on Sudo devices. Read [A lost phone](sudo-approval.md#a-lost-phone).

## All security notes

- The launcher typically runs as **root** (it must write unit files to `/etc/systemd/system`).
  A successful login therefore gives **root-level command execution** as the configured
  `instance.service_user` (Claude running in any directory under `instance.roots`).
- **Access control is the OIDC provider's, plus roles.** The provider decides who can sign in. A role claim in the
  login token decides what a person can do: `read`, `write`, or `admin`. See [Roles](authentication.md#roles). Only an `admin` is
  root-equivalent on every host. A user with no role claim gets `user_auth.default_role`, which is `read` by
  default. The optional `user_auth.allowed_users` list adds a second check for a provider that cannot limit who
  signs in. Bind the application in your provider to the intended users or groups.
- Prefer a dedicated non-root `instance.service_user` where possible, and keep `instance.roots` narrow.
- Sessions are stateless signed cookies valid for 12 hours. Logout clears the cookie but cannot
  revoke a copy of it; replace `session.secret` to invalidate all sessions.
- `user_auth.oidc.issuer` must be **https**. The ID token is not signature-verified on the token-endpoint
  response (it relies on TLS), so with an `http://` issuer a network attacker could forge a login.
  `http://` is accepted only for loopback hosts (`localhost`, `127.0.0.1`, `::1`) or when you
  explicitly set `user_auth.oidc.allow_insecure = true` (not for production); a startup warning is logged.
- Folders created from the UI are `chown`ed to `instance.service_user` when the launcher runs as root and
  that user is not root (uid/gid resolved once at startup with `id -u`/`id -g`; startup fails if
  the user does not exist), so the instance can write to them.
- Path-prefix mounting (e.g. `https://host/rc/`) is not supported; serve at a hostname root.
- **Cloning:** the hub never stores, sees or forwards a GitHub token. A `gh` login stores a long-lived token
  (the `repo` scope by default) for that OS user on that machine. Anyone with root-equivalent access to that machine
  can use it. The launcher login is already root-equivalent, so it can use it too. The launcher shows the one-time
  login code once. It does not log it or write it to disk.
- A clone runs `git` as the run-as user. `git clone` does not copy git hooks or `.git/config` from the repo. The risk is
  in the project files. Claude Code reads files such as `.claude/settings.json` (which can define hooks) and `CLAUDE.md`
  in a trusted folder. The node trusts the new folder after a successful clone, so Claude Code reads those files
  without asking. Clone only repos that you trust.
- The clone passes the credential helper for that one command (`-c credential.helper=!gh auth git-credential`).
  It does not write the helper into the repo.
- **Multi-host:** a hub login is root-equivalent execution on the hub **and on every node** (as each
  node's `instance.service_user`). Compromising the hub gives an attacker everything the hub can reach:
  the hub private key, any shared secrets and every pinned node.
- Nodes enforce their own `instance.roots` regardless of what the hub asks.
- The hub does not send a reusable credential to a managed node. It signs a proof for each request. The
  proof is valid for 30 seconds, for one node, one method, one path and one body. A server that receives
  a proof cannot use it at any other node.
- To cut the hub off from a node, remove the hub key from that node. The identity provider no longer
  provides a kill switch for the hub, because the hub has no account there for nodes.
- Anyone who holds the hub private key can forge valid proofs for every node that trusts the matching public
  key. This stays true until each node's `hub_key` row is replaced.
- Shared-secret node auth is weaker: long-lived and symmetric, with no revocation or audit. Use one
  secret per node. A stolen hub configuration exposes all of them.
- A node can only be impersonated to the hub with its private key (the hub pins the node's certificate).
  The hub can only be impersonated to a node with the hub private key.
- TLS is mandatory between the hub and the nodes. It hides the proofs and the traffic from the network.
- **Command-line client:** a CLI login gives the same access as a browser login, which is root-equivalent
  execution on the hub and every node. The CLI keeps a refresh token in `credentials.json` (mode 600) on the
  user's machine. Revoke it at the identity provider to end that login. The hub cannot revoke it.
- `host add` makes the hub open a connection to any address that the user names, and send it a
  signed proof after the user confirms the certificate fingerprint. The proof is bound to the confirmed
  certificate, so the receiving server cannot replay it at another node. The user already has full control through the
  hub, so this adds no new level of access, but it is a new way to make the hub connect somewhere.
- Only `/healthz` and `GET /cli/config` (two public values) are open. The one mode without login,
  `trusted-network`, admits only a request that comes straight from a loopback, private or Tailscale address in
  `trusted_peers`, with no proxy header and a `Host` that names the hub. Every such request is `admin`. Read
  [Trusted network](authentication.md#trusted-network) for its limits.
