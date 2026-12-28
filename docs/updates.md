# Updates

The hub checks GitHub for new releases. It can update itself, every node, and the `claude-rc` client on each machine. You start an update from the web UI or from the CLI. In the web UI, every update starts on the Updates page. Nothing updates by itself.

| Where | What |
|---|---|
| Web UI, Updates page | Update the hub, update all nodes, or update one node. |
| `claude-rc update --all-nodes` | Update every node, then the hub, then this client. Read [Update every machine with one command](cli.md#update-every-machine-with-one-command). |
| `claude-rc update --node <id>[,<id>...]` | Update only the named nodes. Read [Update every machine with one command](cli.md#update-every-machine-with-one-command). |
| `claude-rc node update` | Run on a node: update its server binary. |
| `claude-rc update` | Update this client. |

An update through the hub (the web UI, `claude-rc update --all-nodes` and `claude-rc update --node`) needs the `admin` role. `claude-rc update` and `claude-rc node update` need no login, because they change only the machine where they run.

When a machine is out of date, a banner on every page of the web UI says so.

<img src="images/screens/update-banner.png" alt="The update banner above the instance list" width="300"> <img src="images/screens/updates.png" alt="The Updates page while a node is out of date" width="300">

## Test builds

A test build is an unreviewed build of a branch. It is not a release. Its version is the next release number with a
suffix, for example `0.33.1-test.ssh.5bf4ca1`. The suffix has the word `test`, the branch name with dots in place of
other characters, and the short commit.

A test build never counts as the latest release. The hub ignores it when it looks for the latest release, and the
release notes never list it. A test build is older than the release with its number. When that release is published, a
machine that runs the test build is stale. The notes of that release then count for the update. The hub never offers a test build as the target of an update. The banner never offers an older release to a
machine that runs a test build. A hub that runs a test build gives its nodes no update target, because the base release
can be unpublished. Update the nodes with `claude-rc update --node <id> --release <tag>`.

To put a test build on a node, run one of these commands:

```sh
claude-rc update --node <id> --release v0.33.1-test.ssh.5bf4ca1
claude-rc node update --release v0.33.1-test.ssh.5bf4ca1
```

The first command runs on any machine with a login and needs the `admin` role. The second runs on the node itself. To
leave a test build, update the node to a release with the same commands.

The web UI shows a test build as `0.33.1 (test build)`.

## Version check and updates in the web UI

The web UI shows the service and client versions of the hub above the New button. The Nodes page shows the versions
of each node. A stale machine carries a mark. A banner at the top of the other pages tells you about updates. The page checks when it
loads and when you return to the tab after more than five minutes.

A machine is stale in these cases:

- The hub is older than the latest GitHub release. This applies to the service and to the client.
- A node is older than the hub. This applies to the service and to the client.
- A local build such as `0.8.3+branch.sha` is compared by the release it is based on (`0.8.3`). The `+branch.sha` part does not count. The page shows the raw version, for example `0.8.3+branch.sha`.
- A test build such as `0.33.1-test.ssh.5bf4ca1` is older than the release `0.33.1` and newer than every release before it. Read [Test builds](#test-builds).
- A version of `dev` has no release. It is never stale.
- If a machine has two client copies, the older copy decides.

The banner has one button, `View updates`. It opens the Updates page and starts nothing. The card of an outdated node on the Nodes page has an `Update` link to the same page.

The Updates page lists each machine that needs an update, with its version and the target version. `Update` on the hub updates it to the latest release. `Update` on a node updates it to the version of the hub, and `Update all nodes` updates them all. The UI never updates anything by itself.

### Release notes that gate an update

Before an update, the page reads the release notes between the running version and the target version. For a machine with an older client than service, the range starts at the client version.

| The notes have | What the row of the update shows |
|---|---|
| A `Breaking changes` section | `Review and update`. The dialog shows the steps. The update button works after you tick `I read the steps`. |
| A `Manual update` section | `See steps`. The dialog has the steps. It has no update button. |
| Neither section | The update button works at once. |

A `Manual update (hub)` section locks only the hub, and `Manual update (node)` locks only the nodes. The dialog shows only the sections for its machine, with a link to the full notes. For long steps, the tick works after you scroll to the end. If the page cannot read all the notes, the row shows `Notes unavailable`, and the dialog links the release page and needs the tick. While the notes load, the button is disabled. A user who cannot update gets `See steps` and can read them. `Update all nodes` works only if no node needs a review or a manual update. The page names the node that blocks it. The page does not save a tick.

The lock is only in the web UI. The `claude-rc` update commands do not read the notes. The running hub does this check, so it starts after you install a release that has it.

While an update runs, the Nodes page and the banner show its step as text. The steps are `downloading`, `verifying`,
`installing-client`, `installing-helper`, `applying-authentik`, `installing`, `restarting`, `failed` and `up-to-date`.
The steps `installing-helper` and `applying-authentik` appear only on a node that has the part. Read
[The sudo helper and the authentik blueprint](#the-sudo-helper-and-the-authentik-blueprint). A client step adds the
path of the client, for example `installing-client: /usr/local/bin/claude-rc`. The step `failed` shows in the error
color. A warning that starts with `authentik:` also shows in the error color. Below the step
is an output panel with the lines of output of the update, newest at the bottom. The panel follows new lines while you
are at the bottom. It is open while the update runs. A finished update shows its panel closed. A page that opens late
gets the lines that the hub already holds. The hub keeps the last 200 lines of each machine in memory only, so a hub
restart clears them.

A node that stops during its update has the status `restarting`. The Nodes page shows `restarting`, and the node
stays in the Nodes menu with the status in its text. After 90 seconds without an answer, the status becomes `offline`. When the node
answers again, the status returns to `ok`. A node that drops its connection without a `restarting` step is `offline`
at once. The hub learns about these changes from an event stream that it holds open to each node, so the page does not
wait for the next poll. The hub logs one line when the status or the reason of a node changes, and none for a repeat.

A machine shows its client in one of four ways:

- The version, for example `0.8.4`, when the node found a client.
- `client 0.8.4+branch.sha`, when the client is a local build. It is compared by the release it is based on. A client of version `dev` shows as `client dev` and is never marked stale.
- `no client`, when the node looked and found none.
- `client not reported`, when the node is too old to report clients or the answer is missing.

A node finds its clients through a client registry. On Linux it is a file that lists each installed client on one line:

```
client <absolute path>
```

The file is `/etc/claude-rc-launcher/installs`. The node reads it only if root owns it and neither the group nor others can
write it. The node applies the same check to the folder. A client entry also needs its real file and folder owned by root,
with no group or other write access. Otherwise the node skips that entry and logs a line. `install-cli.sh` writes the line
when it runs as root or through `sudo`.

On Windows the registry is the value `Client` (a `REG_SZ`) under `HKLM\SOFTWARE\claude-rc`. It holds the full path of
`claude-rc.exe`. `install.ps1`, the elevated installer, writes it. By default only administrators can write under
`HKLM\SOFTWARE`, so the node does not check the key. A missing key is normal and gives no log line. The node ignores a
value that is not a local path to a file named `claude-rc.exe`.

The node also always scans for clients. On Linux, it scans the `PATH` and the `~/.local/bin` folders of the service user
and of root. On Windows, it scans the `PATH` (split on `;`) and two default places under `%ProgramFiles%`:
`claude-rc\bin\claude-rc.exe` and the older `claude-rc\claude-rc.exe`. Registered entries come first, and each real file
appears once. Only the scan finds a client installed without administrator rights.

The hub restarts while it updates, and the page reconnects by itself.

## The sudo helper and the authentik blueprint

A Linux node update also keeps two parts of [sudo approval](authentication.md#sudo-approval) in step with the release. Both parts are optional. A node that does not use them is not changed.

### The sudo helper

If the file `/usr/local/libexec/claude-rc-elevate` exists, the update installs the helper of the same release. A node without `elevate install` gets no helper. The order of one update is:

1. The update downloads and checks the agent.
2. The update downloads the helper `claude-rc-elevate-linux-<cpu>` and checks it against `SHA256SUMS`.
3. The update installs the clients.
4. The update installs the helper. The step is `installing-helper`.
5. On the authentik host, the update applies the blueprint. The step is `applying-authentik`.
6. The update installs the agent and restarts the service.

If the sum of the installed helper equals the sum of the new one, the update does not write it. Otherwise the update copies the old helper to `claude-rc-elevate.prev` in the same folder. It then writes the new helper through a temporary file and a rename. The new helper must answer `version` with the version of the release. If it does not, the update puts `.prev` back and the update fails.

A failure of the helper download, of the sum check or of the install gives `failed`. This happens before the agent changes. The installed clients stay. So the helper and the agent of a node always come from the same release. The update never changes `elevate.json` or the sudoers file.

The report of the update has a `helper` entry with the status `up-to-date`, `updated` or `failed`, or `skipped` on a single-user node, which cannot write the root helper. A helper update without an agent change gives the top-level status `clients-only`, as a client update does.

If the watchdog puts the old agent back, the new helper stays. A helper therefore works with the agent and the client of the release before it.

### The authentik blueprint

On the authentik host only, the update puts the release file `claude-rc-sudo-blueprint.yaml` into the blueprint folder of authentik and reads authentik back. The host needs the `[authentik_blueprint]` table in its configuration. Read [Configuration](configuration.md#the-configuration-file) and [Authentik setup script](authentication.md#keep-the-sudo-objects-in-step-with-the-release). The update does the following:

1. It downloads the blueprint and `claude-rc-sudo-blueprint.expect.json`. It checks both against `SHA256SUMS`.
2. If the file in the folder has the same sum, it writes nothing. Otherwise it copies the old file to `/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev`, outside the watched folder. It writes the new file to a dot file and renames it to `sudo.yaml`, with mode 0644.
3. It reads authentik with the view token about every 3 seconds, or less often when authentik is slow. The step is `applying-authentik`. The limit is 90 seconds. It is shorter when the update has already used much time, because the hub stops waiting for a node after 180 seconds. The limit is 150 seconds minus the time that the update has used, but never more than 90 seconds and never less than 5 seconds.

Before step 2, the agent checks the blueprint folder. The folder and every folder above it must belong to root, and group and others must not be able to write them. Authentik applies every file in the folder with system rights, so a user who can write there controls authentik. If the check fails, the `authentik` entry fails and names the folder. The agent writes nothing. Before the first read, the agent also asks authentik who the view token belongs to. If that user is a superuser, the entry fails.

The read-back passes when all of these are true:

- The blueprint instance `claude-rc sudo` has the status `successful`, and its last applied hash is the SHA-512 of the new file.
- Every value in `expect.json` equals the value in authentik. This covers the three expressions, the stages, the prompt fields, the flow, the order of its stage bindings, the application and its binding for the admin group.
- The safety checks of the sudo setup pass. The flow has no other stage, and no policy sits on the flow or on one of its stage bindings.

The read-back also runs when the file did not change. So it finds a change that somebody made by hand in authentik.

Authentik can also apply the file late, for example when the file watcher of its worker has stopped. Authentik then finds the file in its hourly search. If the only problem at the limit is that authentik still has the old file, the update does not call it a failure of the blueprint:

- The warning says `authentik: waiting for authentik to apply the blueprint`.
- The agent reads authentik again every 5 minutes, for up to 2 hours. It goes on after its own restart, with the file `/var/lib/claude-rc-launcher/authentik/recheck.json`.
- When authentik matches the release, the warning goes away by itself.
- If a later read finds a wrong value or a failed instance, the warning names that problem and the checks end.
- After 2 hours without the new file, the warning tells you to restart the authentik worker. That brings back its file watcher.

The next update of the machine ends these checks and does its own read-back. If the hub is offline when the checks end, it gets the result at the next connection.

`claude-rc node update` and the installer replace the binary only. So the agent on the authentik host does the blueprint step itself, about 2 minutes after it starts with another version. By then the update can no longer roll back:

- It downloads the blueprint of its own release and checks it, as above. If the file in the folder is another one, it writes the new file. That is also true after a rollback or an update to an older release: the file follows the agent that runs.
- It reads authentik back. If authentik did not apply the file yet, it checks again every 5 minutes for up to 2 hours.
- A match clears the `authentik:` warning of the last update. An error replaces it, or adds a warning to the entry of the machine. The journal of the service has the lines of the step.

The agent does this once for each version, and again at each start until it succeeds. It does not do it for a build from source, or for a copy that does not run from the installed path.

An authentik problem never changes the top-level status of the update, and it never stops the update of the agent. The report has an `authentik` entry with the status `up-to-date`, `updated` or `failed`. A failed entry gives the warning `authentik: <error>`. The Updates page shows it in the error color. The message names the field or the problem. It ends with `run authentik-setup --sudo --apply to repair it`. A refused token (HTTP 401 or 403) fails at once. A failure does not put the old file back, because the new file is a checked release file. The update does not repair authentik itself, because a repair needs more rights than the view token has.

### The first release with these parts

The old agent runs the update that installs the first release with these parts. After that update, the node has the new agent, but the old helper and the old expressions. To fix this, do one of these:

- Update the node a second time. The new agent then installs the helper and applies the blueprint.
- Or run `sudo claude-rc-launcher elevate install ...` on each node, and run `authentik-setup --sudo --apply` once on a machine with an admin token. Read [The sudo node files](install.md#the-sudo-node-files).

Before the second update or these commands, the authentik host also needs the one-time setup of the blueprint. Read [Keep the sudo objects in step with the release](authentication.md#keep-the-sudo-objects-in-step-with-the-release).

The hub asks GitHub for the latest release and keeps the answer for five minutes. The browser never calls GitHub. If GitHub
does not answer, the page shows `latest unknown` and offers no hub update.

The hub keeps the last update of each machine in `<state_dir>/updates.json`. The status is `running`, `updated`,
`up-to-date`, `failed`, `rolled back` or `unknown`. Every browser sees the same record.

If the hub runs another version than the one that served the page, the page reloads itself. If the "New" dialog is
open, the page shows a "Reload" bar instead. While a machine updates or restarts, the "New" dialog asks you to tick
"Start anyway" before it starts a session or a clone. The update of a Windows node restarts its sessions, and the banner
says so. The update replaces the two binaries and nothing else. The service definition (the WinSW XML and the launcher
script) is written once by `install.ps1`. The XML carries a version marker, and a node reports it in `GET /api/node`.
If a release needs a newer definition, the banner tells you to run `install.ps1` again on that node. A definition
without a marker counts as version 1. A node reports its platform in `GET /api/node`, so an old node shows no such note until it is updated.

The hub also keeps the last 20 finished updates of each machine, with their output lines, in
`<state_dir>/update-history.json`. The page shows them in the "History" section. The hub update has no output lines,
because the old process ends before the new process settles the record. The route is `GET /api/updates/history`.

The hub writes the story of each update to its journal. The lines start with `[update]`. Lines about the event streams
start with `[events]`. The page writes its own lines to the browser console with the prefix `[claude-rc]`. While an
update runs, the page reads the update record again every 3 seconds. After the event stream reconnects, the page reads
the record and the host list again.

Keep these limits in mind:

- A [single-user node](install.md#single-user-node) (user scope) updates `~/.local/bin/claude-rc-launcher` and restarts
  through its own systemd manager. It skips the sudo helper (`helper` is `skipped`): run
  `sudo ~<user>/.local/bin/claude-rc-launcher elevate update` after it (the `detail` names the path). A user-scope service that runs from another place, such as a
  system unit with `User=`, answers 409, as does a Linux machine whose service is not the installed one. The banner
  shows the message. A Windows node updates like any other node.
- A successful update shows no success message. The banner item disappears and the version text changes.
- The watchdog can roll back a new hub binary that starts and then fails within its first 30 seconds. The record may
  still say `updated` until the next update.
- A node that has the sudo helper cannot update to a release that has no `claude-rc-elevate-linux-*` asset. The update fails at the helper download, before the agent changes. A release from before the helper has no such asset. The update does not skip the helper, because the helper and the agent must come from the same release. To update to such a release, do these steps on the node:
  1. Save the values of `/etc/claude-rc/elevate.json` (the issuer, the client id, the approvers and the run-as users), because `remove` deletes the file.
  2. Run `sudo claude-rc-launcher elevate remove`. It deletes the sudoers file, the configuration and the helper.
  3. Update the node.
  4. When you want sudo approval again, run `sudo claude-rc-launcher elevate install ...` with the saved values. Read [The sudo node files](install.md#the-sudo-node-files). Install only works with a release that has the helper.
- A node that is too old to have the update route needs `claude-rc node update` once.
- Update the nodes first, then the hub. A node without the event route shows as `error (bad response)` until you
  update it. `claude-rc update --all-nodes` already uses this order.
- An older node does not report clients, so it shows `client not reported` until you update it.
- Before this release, a Windows node looked for its client with Linux rules and reported none. After you update it, its
  client version shows.
- Some releases change how the hub talks to the nodes. After such a release, the hub can lose the nodes. Roll such a
  release out by hand.
- An update needs the `admin` role.
