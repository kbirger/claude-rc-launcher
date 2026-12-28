# SSH delegation

SSH delegation lets a Claude Code session log in to another machine over SSH, with your approval. You approve each request on your phone. The access ends at a fixed time, and you can end it earlier.

Without it, a session on a node has no safe way to reach a router or a server. You must leave a key on the node, or type a passphrase by hand. With delegation, the private key stays on the hub, encrypted. A session never holds a key.

## How it works

These terms are used on this page:

- The hub is the machine that runs the web UI.
- A node is a machine that runs sessions. The hub itself is the node `local`.
- A target is a machine that a session wants to reach over SSH.
- An instance is one `claude remote-control` server. Its sessions run on one node.
- A grant is one approved period of access to one target.

The hub makes one Ed25519 key for each target. It locks every key in a vault. Only you can open the vault, with one of your unlock methods: a passkey or a passphrase. You can have several passkeys, for example one on each phone. The hub keeps the vault in `<state_dir>/ssh/vault.json`. The hub keeps the list of targets in `<state_dir>/ssh/targets.json`. Both files have mode 600.

The flow has five steps:

1. A session runs `ssh <target>`. The login waits, and the node sends a request to the hub. Read [Access on the first connection](#access-on-the-first-connection). A session can also ask first with `claude-rc ssh request <target>`.
2. The hub shows a pending request on the Access requests page. A badge on the menu counts the pending requests.
3. You approve the request, and you unlock with one of your passkeys or your passphrase. Every grant needs a new unlock.
4. The hub holds the key in memory for the length of the grant. The `ssh` program asks an agent on the node for a signature. The agent has no key. It forwards each sign request to the hub, and the hub signs.
5. The grant ends. The hub destroys the key in memory. The agent gets no more signatures for this grant.

The node agent holds no key. A root user on a separate node can use the socket during a grant, but cannot copy the key. After the grant ends, the socket gives no signature.

The hub signs only logins. For every grant, it checks that the data to sign is an SSH login to the account of the target with the key of the grant. So a session cannot use a grant to sign a file or a Git commit, for example with `ssh-keygen -Y sign`.

This guarantee does not hold on the own host of the hub (the host `local`). Sessions there run with the trust of the hub. A root session on that host can read the memory of the hub during a grant, and so the open key and the unlock. It can also read `vault.json` and `hub-key.pem`. When you allow requests from instances of `local`, you give up the "cannot copy" guarantee for root sessions there.

A grant has one of three states: `pending`, `active` and `ended`. A grant ends with one of these reasons: `expired`, `revoked`, `denied`, `node-lost`, `target-disabled` and `hub-restart`. A maintenance grant ends with `done` after its one run. The hub writes one audit line for each step.

Read [Architecture](#architecture) for diagrams of the parts and of one grant.

A grant lasts 60 minutes by default and 480 minutes at most. When you approve, you can change the time. A test grant lasts 1 minute. A grant cannot be extended. These limits are fixed in the code. No configuration key changes them.

A request that nobody answers expires after 10 minutes. The command `claude-rc ssh request` then fails with `no answer from the hub`, and a login that still waits fails.

## Set up

Do these setups in order. You do the hub setup once. You do the node, target and instance setups once for each node, target and instance. The hub, node and target setups need the `admin` role. The instance setup needs the `write` role, because it is an instance option. A `write` user can already run any command on the host. An admin still approves each grant.

### Hub setup

1. Open Settings in the menu, then SSH access. The menu shows the entry only to an admin.
2. Choose the first unlock method. You can add more later, under Unlock methods.
3. For a passkey, tap Continue. The browser registers the passkey. If the passkey gave no secret yet, tap Test your passkey. If the passkey has no PRF support, the page offers the passphrase. For a passphrase, type it twice.
4. Write down the recovery code that the page shows. The hub shows it once.
5. Type the first group of four characters of the code, and tap Finish.

Until the setup is done, every SSH route except the status answers `SSH access is not set up`.

A passkey is tied to the host name of the hub. If the name of the hub changes, the passkey stops working.

### Node setup

A Linux node needs the OpenSSH client program `ssh`. It also needs the folder `/run/claude-rc-ssh`, which the node makes itself. A node holds sockets there. Each instance has a folder of its own with mode 700. A Windows node uses named pipes instead. Read [SSH requests on a Windows node](#ssh-requests-on-a-windows-node).

1. Open the SSH access page. The Nodes part lists every host.
2. Turn on the switch of the node.
3. Enter the source address of the node. This is the address that a target sees from the node.
4. If the node reaches the target through NAT, enter the address after NAT.

You cannot turn a node on without a source address. The hub puts the address into the `from=` option of the key line.

A Linux node or a Windows node can host sessions that ask for access. A Windows node needs the Windows OpenSSH client. Read [SSH requests on a Windows node](#ssh-requests-on-a-windows-node). A Windows machine can also be a target.

### Add a target in the web UI

Tap Add target on the SSH access page. Fill in the form:

- The target id. It has lowercase letters, digits and hyphens. It is 32 characters at most and starts with a letter or a digit.
- The address and the port. The port is 22 by default.
- The account on the target.
- The system type: `linux`, `windows`, `synology` or `dropbear`.
- Whether the target is a managed target. A managed target runs the launcher as a node of this hub.
- For a managed target of the host `local`, the address is required. Give the LAN address of this machine as the other nodes see it. The hub cannot tell it, and it never takes the address from `public_url`, because that name can lead to another machine. The wizard fills the field with the source address of the node `local` when you entered one.
- The key file. This field is optional. It shows for a managed target of the type `linux` or `synology`. For `linux`, an empty field gives `authorized_keys.claude-rc`. Read [Keys that a job overwrites](#keys-that-a-job-overwrites).
- The nodes that can reach the target. Only nodes with access turned on are listed.

An account name has no spaces, quotes, commas or backslashes. It does not start with a dash. For a Windows domain account, use the form `user@domain`.

The wizard then has these steps:

1. Key. The hub makes the key and locks it in the vault at once. This step needs no unlock.
2. Host key. For an external target, a node reads the SSH host key of the target. The page shows each fingerprint. Compare it with the one that the target shows, and select "They match". For a managed target, the hub reads the host key from the target node, and asks no question.
3. Install. For an external target, the page shows one line to add to the `authorized_keys` list of the account. For a managed target, the hub adds the line through the node.
4. Test. The hub makes a one-minute test grant and asks for a new unlock. A node then runs `ssh` against the target. If the command works, the target becomes `ready`. If it fails, the page shows the error text of `ssh`.

An external target is a machine that does not run the launcher.

The line for the target has this form:

```text
from="<node addresses>",restrict ssh-ed25519 <key> claude-rc:<target id>
```

The `from=` option limits the key to the source addresses of the nodes. The `restrict` option turns off port forwarding, agent forwarding and X11 forwarding. The comment `claude-rc:<target id>` helps you find the line later.

A target has three states:

- `draft`: the key exists, and the test has not passed.
- `ready`: the test passed.
- `disabled`: the hub refuses new grants and ends the active ones.

If a wizard stops before the end, the target stays in `draft`. Tap Continue setup on the target to go on.

### Add a target on the command line

The command `claude-rc ssh target add` runs the same steps as the wizard. It needs the `admin` role and a login. Read [Command-line client](cli.md#ssh-delegation).

For an external target, give the address and a private key of your own:

```sh
claude-rc ssh target add router --type dropbear --address 192.168.1.1 --account admin --node local --identity ~/.ssh/id_ed25519
```

For a managed target, name its host id. You need no key of your own:

```sh
claude-rc ssh target add slon --managed slon --type linux --account root --node local
```

A managed target of the type `linux` gets the key file `~/.ssh/authorized_keys.claude-rc` by default. After `target <id> created`, the command prints `key file: ~/.ssh/authorized_keys.claude-rc`. To use another file in `~/.ssh`, add `--key-file <name>`. Read [Keys that a job overwrites](#keys-that-a-job-overwrites).

For a remote managed host, the address is the host name from the URL of that host. For the host `local`, add `--address` with the LAN address of this machine as the other nodes see it. The hub refuses the command without it.

The command works in this order:

1. It creates the draft target.
2. It makes the key. This needs no unlock.
3. It pins the host key. For an external target, it prints the fingerprints and asks `[y/N]`. Pass `--fingerprint SHA256:<value>` to answer in advance.
4. It installs the key. For an external target, it connects with `--identity` and runs a short script. For a managed target, the hub does the work through the node.
5. It runs the test grant. This needs an unlock. If the hub has a passphrase, the command asks you to type it. Else it prints a link to the web UI and waits until you unlock there with a passkey. The option `--no-test` skips this step.

The key of `--identity` stays on the machine that runs the command. It never goes to the hub. The command trusts only the host key that it pinned in step 3.

### Install notes for each system type

The page shows the notes for the type of the target. These are the same notes:

- `linux`: append the line to `~/.ssh/authorized_keys`. The folder needs mode 700 and the file needs mode 600. This type covers Proxmox. On a Proxmox cluster node, the file of root is shared with the cluster.
- `windows`: OpenSSH Server must run. For an administrator account, append the line to `C:\ProgramData\ssh\administrators_authorized_keys`, and limit that file to SYSTEM and Administrators. For any other account, use `%USERPROFILE%\.ssh\authorized_keys`.
- `synology`: turn on the user home service and SSH in DSM. Use the same file as `linux`. If other users can write to the home folder, DSM refuses a key.
- `dropbear`: paste the line into Administration, System, Authorized Keys in the router web page. This type covers Asuswrt-Merlin. Dropbear has no `from=` flag and refuses a line that has one. So the line for this type has no `from=`, and the router does not limit the key by address. Your approval of each grant is the control.

### Keys that a job overwrites

Some machines run a job that rewrites `authorized_keys`. For example, a cron job copies the file from a gist every hour. The job removes the key line of the hub. Three ways solve this problem.

This section uses these terms:

- A key file is the file in `~/.ssh` that holds the key line of a target.
- An sshd drop-in is a file in `/etc/ssh/sshd_config.d`. sshd reads it as a part of its configuration.
- A marker comment is the first line of a drop-in that the launcher made. It shows that the launcher manages the file.

#### Way 1: the dedicated key file

A new managed target of the type `linux` uses the key file `~/.ssh/authorized_keys.claude-rc` by default. No other tool writes this file. The file belongs to the account, like `authorized_keys`.

If the `AuthorizedKeysFile` list of sshd does not name a key file, sshd ignores that file. The installers of the hub and the node add the file to that list with the sshd drop-in `/etc/ssh/sshd_config.d/49-claude-rc.conf`. Read [Install](install.md#the-sshd-drop-in). The drop-in holds the marker comment and one line:

```text
# Managed by claude-rc-launcher. Remove it with: sudo claude-rc node sshd remove
AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys2 .ssh/authorized_keys.claude-rc
```

The drop-in loads before the main file, and sshd uses the first value of a keyword. So the line repeats the list that sshd used before, and it adds the new file at the end.

The drop-in keeps the list of the install day. While the drop-in exists, a later change of `AuthorizedKeysFile` in the main `sshd_config` or in a later drop-in has no effect. A drop-in that loads before `49-` wins over the managed drop-in, and the managed targets then fail. After such a change, open a second SSH session and keep it open. Run `sudo claude-rc node sshd remove` and then `sudo claude-rc node sshd install`. If you added a hand-made entry to the managed drop-in, delete its marker comment first, because `remove` deletes the whole file.

To manage the drop-in by hand, run one of these commands on the machine:

```sh
sudo claude-rc node sshd check
sudo claude-rc node sshd install
sudo claude-rc node sshd remove
```

- `check` tells whether sshd reads the file. If sshd reads it, the line shows the list, and the exit code is 0. If not, the exit code is 1.
- `install` reads the list with `sshd -T`, writes the drop-in and tests it with `sshd -t`. Then it reloads sshd. If sshd reads the file already, it changes nothing.
- `remove` deletes the drop-in, but only a drop-in with the marker comment. Then it tests the configuration with `sshd -t` and reloads sshd. After a remove, each target on that machine with the key file `authorized_keys.claude-rc` stops working.

Read [Command-line client](cli.md#the-sshd-drop-in) for the output and the exit codes.

The install stops and changes nothing in these cases:

- The command does not run as root.
- sshd is not installed, or `sshd -T` fails.
- The drop-in path or the folder `sshd_config.d` is a symbolic link.
- The main `sshd_config` has no `Include` line for `sshd_config.d`.
- A file without the marker comment has the name of the drop-in. Add `.ssh/authorized_keys.claude-rc` to its line by hand.
- sshd has `AuthorizedKeysFile none`, so it reads no key file.

In three more cases, the install writes the drop-in and then undoes the write. It puts back the old managed drop-in, or it removes the new one:

- `sshd -t` refuses the new configuration.
- `sshd -T` fails after the write.
- `sshd -T` does not show the file after the write. This means that another file sets `AuthorizedKeysFile` first.

sshd prints the list without quotes. So the install cannot repeat a path that has a space. It splits that path in two, and `sshd -t` can still pass. Before the first install, run `sudo sshd -T | grep -i authorizedkeysfile`. If a path in the list has a space, do not run the install. Add `--no-sshd` to the installer, and write the drop-in by hand. Put quotes around the path with the space:

```text
AuthorizedKeysFile ".ssh/my keys" .ssh/authorized_keys .ssh/authorized_keys.claude-rc
```

When the hand-made line names the file, a later install changes nothing.

A root node is a node whose service runs as root. A managed install is an install of the key line by the node. Before a managed install into a key file other than `authorized_keys`, a root node asks sshd for the list of the account. When the list does not name the file, the install fails with this text:

```text
sshd does not read ~/.ssh/authorized_keys.claude-rc for <account>. Run on this machine: sudo claude-rc node sshd install
```

If the global list names the file but a `Match` block gives the account another list, the install fails with this text:

```text
A Match block in the sshd configuration sets another AuthorizedKeysFile list for <account>. The owner must add .ssh/authorized_keys.claude-rc to the list of that Match block on this machine.
```

In that case, `sudo claude-rc node sshd install` does not help, because it changes the global list only. Find the block with `sudo grep -rniE -A10 '^[[:space:]]*match' /etc/ssh/sshd_config /etc/ssh/sshd_config.d`. Add `.ssh/authorized_keys.claude-rc` to the `AuthorizedKeysFile` line of that block. Then run `sudo sshd -t` and reload sshd.

A node that does not run as root cannot ask sshd. It skips the check, and the command prints this note:

```text
note: the node did not check that sshd reads ~/.ssh/authorized_keys.claude-rc. It is not root, or its version is older. If the test fails, run sudo claude-rc node sshd check on the machine.
```

The web wizard shows the same note on the Test step. For such a node, check the list by hand with `sudo sshd -T | grep -i authorizedkeysfile`.

To use another file, add `--key-file <name>`. To keep the key line in `authorized_keys`, add `--key-file authorized_keys`:

```sh
claude-rc ssh target add slon --managed slon --type linux --account root --node local --key-file authorized_keys
```

The web wizard has the field Key file for the same choice. Leave it empty for `authorized_keys.claude-rc`. Type `authorized_keys` to use the main file.

- The name starts with `authorized_keys`. Up to 48 more letters, digits, dots, dashes or underscores can follow. Examples are `authorized_keys2` and `authorized_keys.claude-rc`.
- The name is a plain file name in `~/.ssh`. A path or another ssh file, such as `known_hosts`, is refused with a 400.
- An external target and the types `dropbear` and `windows` do not take a key file. The hub refuses it with a 400.
- A `synology` target has no default key file. Without a key file, it uses `authorized_keys`.
- For a key file other than `authorized_keys.claude-rc`, the install command adds nothing to the list of sshd. Add the file to `AuthorizedKeysFile` yourself.
- A retire removes the key line from the same file that the install used.
- No route changes the key file of an existing target. Read [Move an existing target to the key file](#move-an-existing-target-to-the-key-file).

For another key file that sshd does not read, the install fails with this text:

```text
~/.ssh/<file> is not in the AuthorizedKeysFile list of sshd for <account>. The owner must add .ssh/<file> to that list on this machine.
```

The node must run a version that knows key files. An old node ignores the key file and writes the line into `authorized_keys`. The hub then asks the same node to remove that line. The install fails with this text:

```text
the node does not know key files: update the node first, then install again
```

When that removal fails too, the text also tells you to remove the line from `~/.ssh/authorized_keys` by hand. Update the node, and then install again.

A node that was installed before this release has no drop-in. On such a node, run `sudo claude-rc node sshd install` once. The commands `claude-rc update` and `claude-rc node update` do not run it. When sshd does not read the file, a root Linux node logs one line at each start:

```text
ssh: sshd does not read ~/.ssh/authorized_keys.claude-rc, so a new managed Linux target on this node fails. Run on this machine: sudo claude-rc node sshd install
```

The hub logs the same line for its own host. If `claude-rc` is not on the path of sudo, run `sudo /usr/local/bin/claude-rc-launcher sshd-dropin install`. If the machine of the hub is a target of the host `local`, run `sudo /usr/local/bin/claude-rc-launcher sshd-dropin install` on it once.

#### Way 2: a root-owned folder

In this way, the account owner cannot change the key line. The owner of the machine writes the key line into a folder that belongs to root. A root user runs these steps once for each machine. Replace `<hub key line>` with the line of the target. Replace `<account>` with the account name on the machine.

Before you run the block, do these steps:

1. Open an SSH session to the machine. Keep it open until a second login works.
2. Run `sudo sshd -T | grep -i authorizedkeysfile`. Keep every entry of that output in the new `AuthorizedKeysFile` line. The line in the block is an example, so edit it to match that output.
3. If `/etc/ssh/sshd_config.d/49-claude-rc.conf` exists, the third command of the block does nothing. Run `sudoedit` on that file, and add `/etc/ssh/claude-rc/%u` to its line. Then delete the marker comment line, so that `claude-rc node sshd install` and `remove` leave the file alone.
4. After the block, open a second SSH login to the machine. If it fails, undo the change in the open session, and reload sshd again.

```sh
sudo mkdir -p /etc/ssh/claude-rc
echo '<hub key line>' | sudo tee /etc/ssh/claude-rc/<account> >/dev/null
[ -e /etc/ssh/sshd_config.d/49-claude-rc.conf ] || echo 'AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys2 .ssh/authorized_keys.claude-rc /etc/ssh/claude-rc/%u' | sudo tee /etc/ssh/sshd_config.d/49-claude-rc.conf >/dev/null
sudo chmod 755 /etc/ssh/claude-rc && sudo chmod 644 /etc/ssh/claude-rc/<account> /etc/ssh/sshd_config.d/49-claude-rc.conf
sudo chown root:root /etc/ssh/claude-rc /etc/ssh/claude-rc/<account> /etc/ssh/sshd_config.d/49-claude-rc.conf
sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)
```

- The drop-in loads before the main file. sshd uses the first value of a keyword. So the line must repeat the files that sshd already uses. Check them with `sudo sshd -T | grep -i authorizedkeysfile` before you write the line.
- The folder and the files must belong to root. If another user can write them, sshd refuses the key.
- The owner installs the line in the folder, and the hub only signs. The hub never writes to `/etc/ssh`. For a managed target, the hub still writes its line into the key file of the target.
- The line names `.ssh/authorized_keys.claude-rc`, so a node check passes on this machine.
- If a path in the list has a space, put quotes around that path in the line.
- This drop-in has no marker comment. `claude-rc node sshd install` and `remove` never change a file without the marker comment.
- The drop-in works only when the main `sshd_config` has the line `Include /etc/ssh/sshd_config.d/*.conf`. The line is near the top of the file, after the comments. Debian 11, Ubuntu 20.04 and newer releases do this. Check it with `grep -n Include /etc/ssh/sshd_config`.
- The name starts with `49-` because the drop-in must load first. It must load before the main file and before other drop-ins that set the same keyword. So it loads before `50-cloud-init.conf`.

#### Way 3: a dedicated account

Make an account for this tool. Give it its own home folder. Nobody else writes its `authorized_keys`, so no job removes the line. Use this account as the account of the target.

### Move an existing target to the key file

A target keeps its key file for its whole life. No route changes it, and no migration changes it. A target from before this release has no key file, so it uses `authorized_keys`.

Until the move, a change of the nodes writes the new key line into `authorized_keys`. A job that rewrites that file then removes the line.

To move a target to `authorized_keys.claude-rc`, retire the target and add it again. The cost is a new key, a new unlock and a new test grant.

These steps are for a managed target on a Way 2 machine. Such a machine has a hand-made drop-in and the root-owned folder `/etc/ssh/claude-rc`.

1. Update the hub first. The hub picks the default key file. An old hub puts the line into `authorized_keys` again, and the job removes it.
2. Update the node on the machine. Update the `claude-rc` command there too.
3. Open an SSH session to the machine. Keep it open until step 6 is done.
4. Run `sudoedit /etc/ssh/sshd_config.d/49-claude-rc.conf`. Add `.ssh/authorized_keys.claude-rc` to its `AuthorizedKeysFile` line. Keep `.ssh/authorized_keys` and every other entry in that line. Your own login can depend on those files.
5. Run `sudo sshd -t`. If the test passes, run `sudo systemctl reload ssh || sudo systemctl reload sshd`.
6. Open a second SSH login to the machine. If it fails, undo the edit in the open session, and reload sshd again.
7. Run `sudo claude-rc node sshd check`. Expect a line that starts with `sshd reads .ssh/authorized_keys.claude-rc`. If sudo does not find `claude-rc`, run `sudo /usr/local/bin/claude-rc-launcher sshd-dropin check`. If the line starts with `sshd does not read`, stop. Check the edit of step 4. Do not retire the target.
8. Write down the id, the managed host id, the system type, the account, the port and the nodes of the target.
9. Retire the target on the SSH access page of the web UI. The CLI has no retire command. Read the notice. It can say that the key line was not on the machine, because the job removed it.
10. Add the target again with the same id and no key file. Use the values of step 8.
11. Unlock the new key, and let the test grant pass.
12. Remove the old line from `/etc/ssh/claude-rc/<account>` by hand. The line ends with `claude-rc:<target id>`.

A retire deletes the record of the target, so step 8 keeps the values for step 10. The card of a target on the SSH access page shows its address, port, account, system type and nodes. The managed host id is the id of the machine in the output of `claude-rc hosts`.

For step 10 on the command line, use this command. If the port is not 22, add `--port <n>`.

```sh
claude-rc ssh target add <id> --managed <host id> --type linux --account <account> --node <ids>
```

The command prints `key file: ~/.ssh/authorized_keys.claude-rc`. It asks you to unlock twice: once for the key and once for the test grant. In the web UI, leave the Key file field empty.

From step 9 to step 11, sessions cannot use the target.

The old line in step 12 is harmless, because the retire deleted its private key. Remove it to keep the file clean.

On a machine without a hand-made drop-in, steps 3 to 6 are one command: `sudo claude-rc node sshd install`. Step 12 does not apply.

### Instance setup

No instance can request access by default. Open the More menu of the instance card, choose the entry that opens the instance options, and turn on Allow SSH requests. A change restarts a running instance. The web UI sets this option. The CLI has no flag for it.

A session of the instance can then run `claude-rc ssh`. It sees only the `ready` targets that list its node. A `draft` target is not in the list, and a request for it fails. For each target, it sees the id, the account and the address. It never sees a key.

The node knows the instance from the channel that the session uses. On Linux, each instance has its own control socket in a folder that only the instance user can open. On Windows, each instance has its own token. A root session on Linux, or any session on Windows, can use the channel of another instance. So the approval screen shows the instance name as a claim and not as proof.

### Access on the first connection

A session reaches a target with a plain `ssh <target>`. It needs no `claude-rc` command and no extra flags. `git`, `scp`, `rsync` and Ansible work in the same way, because they run `ssh`.

These things happen:

1. The first login opens a request, and you get a push message. The login waits.
2. You approve the request and unlock. The login then goes on.
3. Later logins of the instance to this target use the same grant, until its time ends. Then the next login asks again.

Logins of one instance that wait for the same target share one request. There is no limit on the number of requests. If a session runs `ssh` again after a deny, you get a new request.

Approve within about 2 minutes. The target closes a login that takes too long. The default of OpenSSH is 120 seconds (`LoginGraceTime`). If you are slower, this login fails, but the request stays open for 10 minutes. If you approve in that time, the next login works at once.

On a Windows node, the session must use the OpenSSH client of Windows. Read [SSH requests on a Windows node](#ssh-requests-on-a-windows-node).

When a grant of `claude-rc ssh request` ends, for example because you revoke it, the next `ssh -F` of the session on a Linux node prints `The SSH access to <target> has ended`.

#### What the way needs

- The instance has Allow SSH requests on, and it runs as the account of the node service. An instance that runs as another account uses `claude-rc ssh request`.
- The instance started after the update of the node. At its start, the node writes the variable `CLAUDE_RC_SSH_AGENT` into the units of the instances that exist, but it restarts no instance. It skips an instance that another change is busy with, until the next start of the node. Restart a running instance once. Until then, its sessions use `claude-rc ssh request`.
- The hub and the node both have a version that knows this way. You can update them in any order.
- The client is OpenSSH 8.9 or newer, or a program that runs it. The client must send the host binding, a message that proves to the agent which server the connection is for. An older OpenSSH, `dbclient` of Dropbear, paramiko and the SSH library of Go do not send it. They get no key from this agent. Use `claude-rc ssh request` for them.

#### Files in the home of the account

The node writes these files for its own account. They hold no secret.

| File                               | Content                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| `~/.ssh/config.claude-rc`          | The blocks of the targets. Changes to this file are not kept. |
| `~/.ssh/claude-rc/known_hosts`     | The pinned host key of each target.                           |
| `~/.ssh/claude-rc/<target id>.pub` | The public key of each target.                                |

The node also adds one line at the top of `~/.ssh/config`. It makes the file if there is none, and it changes nothing else in it. The path is absolute:

```text
Include /home/<user>/.ssh/config.claude-rc
```

The blocks apply only inside a session, where `CLAUDE_RC_SSH_AGENT` is set. In your own shell, `ssh` works as before. Other hosts also work as before, in a session too.

The node writes the files again when the hub sends the list of targets. It checks every new file with `ssh -G` first. If the check fails, it keeps the old file and logs the reason. The log lines start with `ssh config:`.

In these cases, the node does not write everything:

- `~/.ssh/config` is a link, or other users can write to it. Write access for the main group of the account (mode 664, the default of Debian and Ubuntu) is fine. The node does not change it, and it logs the line to add by hand.
- A target has a value that `ssh` could read in another way, for example an account with `%`. The node leaves out this target and logs it. Use `claude-rc ssh request` for it.
- Another node on the same account wrote `config.claude-rc`. The node leaves the files alone and logs one line.

To turn this off, set `install_ssh_config = false` in the `[instance]` table of `config.toml`, and restart the node. The node then removes its own files. The `Include` line stays, and it does nothing without the file. Read [Configuration](configuration.md).

#### Logins by account and address

A block also covers the account and the address of a target, for example `ssh admin@192.168.1.1`. So a Git remote or a script that names the address works too.

This changes logins that worked before. If a session logs in to `<account>@<address>` of a target with a key of its own today, the same command now asks for your approval.

This does not lock out a key that the session already has. If the ssh config of the account names an own key with `IdentityFile` for all hosts or for this address, `ssh` tries that key after a deny. If the target accepts it, the login works without your approval. `ssh` has no setting that prevents this. To close the gap, remove the public key of that own key from the target.

Another account on the same address does not match. An address without an account matches only if the local account has the same name as the account of the target.

A target works by its name only in these cases. The node logs one line for each:

- Another target has the same account and address, for example on another port.
- The account has a character other than letters, digits, `.`, `_`, `-`, `+` and `@`.
- The address is the id of another target.

#### Ansible and shared connections

The blocks turn off shared connections (`ControlMaster no`). Flags on the command line win over the file. Ansible sets such flags by default, with `ControlPersist=60s`. So its connection can stay open for a minute after the last task, also when the grant has ended. To stop this, set `ssh_args = -o ControlMaster=no` in the `[ssh_connection]` section of `ansible.cfg`.

#### One account is one trust zone

All sessions of one account can use the sockets of each other. So a session can use an open grant of another instance of the same account. This is also true for `claude-rc ssh request`. A grant still works only for its target and only until it ends, and no session can copy the key. If two instances must not share access, run them on different nodes or accounts.

### The ssh-access skill

A session does not know about `claude-rc ssh` by itself. The node installs a Claude Code skill that teaches it. The skill is named `ssh-access`.

The skill tells the session to list the targets first. Then the session checks whether `ssh <target>` can ask for access by itself. If it can, the session runs `ssh <target>` and waits. It runs it once more after a timeout, and it stops after a deny.

If it cannot, or if the session wants to give you a reason first, the session runs `claude-rc ssh request` with the shortest time that works. Without the new way, it then runs the `ssh -F` line that the request prints.

The node writes the skill to `~/.claude/skills/ssh-access/SKILL.md`. The home is the home of the user that the instances run as. This is the `instance.service_user` of the node, and the user of each instance that runs as another user. The hub does the same for the instances of its own host.

The node installs the skill at each start. Every update and every restart of the node refreshes it. A change to the instances also installs it for a new user. A Windows node writes the skill once at start, into the home of the service user. It writes the skill only when the OpenSSH client check passes.

The file has a managed line right after the frontmatter. The line holds a hash of the rest of the file. The node uses this line to decide what to do:

- If the line is there and the hash matches the file, nobody edited it. The node replaces it when a new version exists.
- If the line is there and the hash does not match, someone edited the file. The node keeps it and logs one line. Delete the file to get the current version at the next start.
- If the line is missing, the launcher did not make the file. The node never touches it and logs one line.

The node does the work as the target user and not as root. It refuses a symbolic link at each part of the path. If the node runs as root and has no user to switch to, it does not write the skill.

To turn this off, set `install_skill = false` in the `[instance]` table of `config.toml`. The node then leaves the skill files as they are. Delete them yourself if you no longer want them. See [Configuration](configuration.md).

## First use

Inside a session of an enabled instance on a Linux node, do these steps:

1. Run `claude-rc ssh targets`. The command lists each target as `<id>  <account>@<address>`.
2. Run `ssh <target>`. The command waits.
3. On your phone, open the Access requests page. The request shows the node, the instance, the target, the account and the time. It also shows the line "Started by an SSH connection." and a warning about the power of the account.
4. Tap Approve, set the minutes, and unlock the key. The login goes on.

### Ask first with a reason

The command `claude-rc ssh request` works on every node, also on Windows. Use it to give a reason, to ask for a number of minutes, or when `ssh <target>` cannot ask by itself:

1. Run `claude-rc ssh targets`.
2. Run `claude-rc ssh request <target> --minutes 30 --reason "read logs"`. Both options are optional. The command waits.
3. On your phone, open the Access requests page. The request also shows the reason.
4. Tap Approve, set the minutes, and unlock the key.
5. The command prints the line `approved`, the end time of the access, the path of the socket, the path of the SSH configuration file and the command to run.
6. Run the printed command. It has the form `ssh -F <config> <target>`. In a session that has [access on the first connection](#access-on-the-first-connection), `ssh <target>` uses this grant too.

The command `claude-rc ssh` finds the node through the variable `CLAUDE_RC_SSH_CONTROL`. The unit of an enabled instance sets it. A command that runs elsewhere prints `SSH access is not turned on for this instance`.

Tap Deny to refuse a request. Tap Revoke on an active grant to end it at once.

## Unlock methods

An unlock method opens the vault, and the vault opens every key. A vault has at most 10 methods: any number of passkeys and at most one passphrase. Any one of them approves a grant on any target. The Unlock methods section of the SSH access page lists them, with the date each was added and last used. `claude-rc ssh slots` prints the same list.

A passkey must support the WebAuthn PRF extension. This extension lets the passkey return a stable secret. A test on 2026-11-23 had these results:

- A native Android passkey in Chrome returned a stable secret.
- A Bitwarden passkey returned none, so it cannot unlock keys.
- A hardware key was not tested.

A passphrase works on any device. The hub derives a wrapping key from the passphrase and a salt. A password manager can generate, save and fill the passphrase. It can fill it on the test step, on each approval and on a recovery. It does not fill the recovery code or the target fields. A new passphrase needs at least 12 characters. The hub counts characters, not bytes.

When you approve, the page asks for a passkey first: the browser offers each passkey of the vault, and you tap the one you have. If the vault has a passphrase too, a link under the button switches to it. The command line uses the passphrase when the vault has one. Else it prints a link to the page.

Each passkey on the page has a `Check my passkey` button. A tap asks the passkey for one secret and sends nothing to the hub. A good result proves that the passkey returns a PRF secret now.

A wrong unlock fails with `the unlock does not open the key`. No grant is lost. Try again.

### Add or remove an unlock method

1. Open the SSH access page, then Unlock methods.
2. To add a passkey, tap Add passkey on the device that holds it. The browser registers a new passkey. Tap Test your passkey if the page asks. Then tap Confirm, and unlock with a method that you have already, such as the passphrase or a passkey that this browser can reach.
3. To add the passphrase, tap Add passphrase, type it twice, and unlock with a passkey.
4. To remove a method, tap Remove next to it, and unlock with another method. The last method cannot go.

A passkey is tied to the host name of the hub. Add a passkey on each phone that should approve, so that a lost phone does not lock you out.

A removed method has no copy of the vault key in `vault.json` any more. An older backup of `vault.json` still has one. If you fear that a lost phone or a known passphrase could meet such a backup, rotate the vault with `POST /api/ssh/unlock/rotate`. Read [Unlock methods](api.md#unlock-methods). The rotation keeps the method that unlocks it and the recovery code, and removes the others. The page has no button for it.

### The recovery code

The recovery code is one more way to open the vault. The hub makes it at the setup and shows it once, in groups of four characters. The hub keeps only the public half.

Keep the code away from the hub. Without it and without an unlock method, nobody can open the keys.

### Recover with the recovery code

Use the recovery code when you have lost every unlock method. A recovery makes one new unlock method and removes all the others. It keeps the keys, the targets and the lines on the targets.

1. Open the SSH access page. Tap Lost every unlock method? Recover.
2. Type the recovery code.
3. Choose the new unlock method. For a passkey, the browser registers it. If the passkey gave no secret yet, tap Test your passkey. If the passkey has no PRF support, the page offers the passphrase.
4. For a passphrase, type it twice. The two must match, because a typo locks the vault under a passphrase that nobody knows.
5. Tap Continue. The hub switches to the new method and ends every active grant. Tap Close.

A recovery ends all active grants, because a lost or stolen phone must not leave grants alive. The keys need no other step. Add your other passkeys again afterwards.

The recovery needs the recovery code. If you lost the code too, you cannot recover. Stop the hub and delete the folder `<state_dir>/ssh`. Start the hub and run the setup again. Then add each target again, and remove the old lines from each target.

### Move from keys.json to the vault

A hub from before the vault keeps one locked key for each target in `<state_dir>/ssh/keys.json`, with one unlock method. It still approves grants with that method. It makes no new key, and it has no list of unlock methods, until you move the keys to the vault.

The SSH access page shows a banner to an admin. Tap Move the keys, and choose how to open the old keys:

- My passkey: one tap for each key, then one more tap that makes the same passkey the first method of the vault.
- My passphrase: type it once. The vault keeps the same passphrase. If it is shorter than 12 characters, type a new one for the vault.
- The recovery code: it opens every key at once. Then choose the first method of the vault.

The recovery code stays the same. The hub keeps the old file as `keys.v1.json`. The old unlock method still opens that file, so delete it once the move works. A recovery on such a hub does the move in the same step.

## End access

Access ends in these ways:

- It expires at the end time.
- You tap Revoke.
- You disable a target. The hub ends its active grants and refuses its pending requests.
- The host key of a target changes to another one. The hub ends the active and the pending grants of the target, because you gave them for the old host. It also sends the new key to the nodes. The first host key of a target ends no grant.
- You retire a target. The hub ends its active grants, refuses its pending requests, and deletes the target and its key. For a managed target, the retire waits a few seconds for the node.
- The hub restarts. This ends all grants, because grants live in memory only.
- A node loses its event stream to the hub. The hub ends the active grants of that node. When the node comes back, the hub also ends the pending requests that an SSH connection started. The next `ssh` asks again.
- You remove a node from the hub. The hub ends all grants of that node, also the pending requests.
- You turn off Allow SSH requests for an instance, or you delete the instance. The node closes the agent and the control socket of the instance and tells the hub. The hub ends all grants of that instance with the reason `revoked`.

Disable a target to stop new grants and keep the key. Tap Enable to use it again. The target goes back to `draft`, and you must run the test again. A session cannot request a `draft` target, so the target is not usable until the test passes.

### Change the nodes of a target

An admin can change the nodes of a target after it exists. The target keeps its key and its state.

- In the web UI, press Edit nodes on the target, check the nodes, and press Save. Only nodes with access turned on are offered. A node that the target has now stays on the list, so that you can take it out.
- On the command line, run `claude-rc ssh target update <id> --node <id>[,<id>...]`. The list replaces the old list.
- A client can send `PATCH /api/ssh/targets/<id>` with the body `{"nodes": ["<host id>", ...]}`. The body can also carry `state`, and it needs at least one of the two fields.
- The hub refuses a host id that is not valid, a duplicate and an unknown host. A list has at most 200 nodes. The answer is 400.
- If the target has a key, one node of the new list needs access with a source address. If none has, the answer is 409.
- The hub tells the old nodes and the new nodes about the new list.
- When a node leaves the list, the pending and the active grants of this target on that node end. Grants on the other nodes stay.

The `from=` part of the key line lists the source addresses of the nodes. A new list can change it.

- For a managed target with a key, the hub installs the line before it stores the list. The install replaces the old line of the same key, so no second line stays. It keeps the file mode and works for `authorized_keys` and for a key file.
- The hub asks the node every time, because the line on the machine can be out of date. The node writes nothing when the exact line is there.
- When the install fails, the old list stays, no grant changes and the answer is 502. The text says that the key line was not updated.
- A target without a key has no line yet. The hub only saves the list, and an empty list is accepted.
- For an external target with a key and no provisioner, the answer holds the new line in `installLine`. The web UI shows it with a Copy button, and the command prints it. Replace the old line that ends with `claude-rc:<target id>` with the new line.
- A `dropbear` target is an exception. Its line has no address limit, so the line stays the same. The answer has no `installLine`, and the page and the command say so.
- For an external target with a provisioner, the hub changes the line after your approval. Read [Change the nodes of a target with a provisioner](#change-the-nodes-of-a-target-with-a-provisioner).
- The route `GET /api/ssh/targets/<id>/provision` always gives the line for the current list.

### Retire a target

A retire deletes the target and its key. The target does not stay in the list, and the hub keeps no record of it. The audit log still shows who retired the target.

The old key line on the machine is harmless, because the private key is gone. Nobody can use the line any more.

- For a managed target, the hub also asks the node of the target to remove the key line. This works when the node is reachable.
- The node removes only a line that ends with the key and the comment `claude-rc:<target id>`. It keeps every other line. The file keeps its mode. A run as root keeps the owner. When the account is not root, the file belongs to the account.
- The node removes the line from the key file that the target uses. That file is `authorized_keys` unless the target has a key file.
- The node refuses to change a key file or a `.ssh` folder that is a symbolic link. The notice then shows a failed removal.
- For an external target without a provisioner, the hub cannot reach the machine. The page shows the line that ends with `claude-rc:<target id>`. Remove that line from the `authorized_keys` file of the account.
- For an external target with a provisioner, the retire waits for your approval and removes both lines. Read [Retire a target with a provisioner](#retire-a-target-with-a-provisioner).

After a retire, the page shows one notice with the result. The result is one of these:

- The key line was removed from the machine.
- The key line was not on the machine.
- The hub failed to remove the key line. The notice gives the reason. Remove the line yourself.
- The target is external and has no provisioner. Remove the line yourself.

A failed removal never stops the retire. The id is free after a retire. You can add a target with the same id again, and it starts in `draft`. A target in `draft`, `ready` or `disabled` keeps its id, and the hub refuses a second target with that id.

## The provisioner key

An external target has no launcher node on it. So the hub cannot change the key line on the machine by itself. Without more help, you paste a new line after a change of nodes. You also remove the line by hand after a retire.

A provisioner key removes these manual steps. It is a second Ed25519 key for the target. The hub holds it encrypted, like the main key. It can run one small script on the target and nothing else. The script can switch the main key line on and off. It can also change the source addresses of that line. It cannot add any other key.

Each use is a maintenance grant. A maintenance grant is a grant that runs one action on the target with the provisioner key. You approve it on the page with your passkey or passphrase, like any grant. The page names the target and the action before you unlock.

### What the provisioner key does

- It lets the hub change the `from=` list of the main line after you change the nodes.
- At a retire of the target, it lets the hub remove both key lines.
- If a job removed the main line, it lets the hub put that line back. This action is Reinstall key line.

A maintenance grant lasts 1 minute and ends after its one run. It never opens the main key. A session can never create one. Only an admin can start one.

Read [Security](security.md#the-provisioner-key) for the threat model.

### Install the provisioner key

The install needs a private key of your own that already logs in to the target. It stays on your machine, and it never goes to the hub. The install works for the system types `linux`, `synology` and `dropbear`. It does not work for `windows` or for a managed target. A managed target keeps its node path.

The install also needs these conditions:

- The maintenance node has SSH access on, with a source address. It is the host `local`, or the node that `ssh.maintenance_node` names in the [configuration](configuration.md#the-configuration-file). A hub without sessions has no maintenance node until you name one. For a `dropbear` target, that address must be an IP address.
- Every node of the target has an exact source address or host name. The provisioner refuses `*`, `?` and a CIDR range.
- The hub machine has an `ssh` program.

If a condition is missing, `GET /api/ssh/targets/<id>/provisioner-install` answers 409 with the reason. The command shows that text.

To add a new external target with a provisioner, add `--provisioner` to the add command:

```sh
claude-rc ssh target add slon --type linux --address 192.168.1.50 --account root --node local --identity ~/.ssh/id_ed25519 --provisioner
```

The command does the steps of a normal add, and then these steps:

1. It asks the hub to make the provisioner key. This needs no unlock.
2. It runs the install script of the hub on the target, with the key of `--identity`. The script writes the provisioner script and adds the provisioner line.
3. It tells the hub that the install worked. The hub then stores the script path and the source address of the node `local`.
4. It runs the test grant of the main key, as for any add.
5. It runs a maintenance grant with the action Reinstall key line, and it asks you to approve. This proves the whole chain before you need it on a phone.

The flag `--no-test` skips the two proofs.

To add a provisioner to a target that exists, run this command:

```sh
claude-rc ssh target provisioner slon --identity ~/.ssh/id_ed25519
```

The command needs a pinned host key. If you pass `--fingerprint SHA256:<value>`, it checks that value against the pinned key. If a step fails, the output names the command that repairs it.

The command replaces an existing provisioner key. The install removes every old provisioner line of the target, also the line of an older key. It writes the script again. To rotate the key, delete the key through the API and run the command again.

The web UI cannot install the provisioner, because the install needs your own key. It shows the command on the last step of the wizard. A link with `provisioner=1` opens the card that makes the key for the command. Read [Web UI](web-ui.md#provisioner-key-and-maintenance).

### Files on the target

On Linux and Synology, the files are in `~/.claude-rc`. The folder has mode 700.

- `provisioner-<target id>.sh` is the script. It has mode 700.
- `provisioner-<target id>.from` is the state file. It holds the current `from=` list of the main line. It has mode 600.

The provisioner line in `~/.ssh/authorized_keys` has this form:

```text
from="<source of local>",restrict,command="<script path>" ssh-ed25519 <blob> claude-rc-provisioner:<target id>
```

The source of `local` is the address that you set for the node `local`. The hub connects to the target through that node. The `command=` part makes sshd run the script for every login of this key. The flag `restrict` turns off the terminal and all forwarding.

The script accepts five commands and refuses anything else. It never runs a command that the caller sends.

| Command          | What it does                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `on`             | Writes the main line with the list from the state file.                                                        |
| `off`            | Removes the main line. The state file stays.                                                                   |
| `sources <list>` | Writes the new list to the state file. If the main line is present, it rewrites that line.                     |
| `status`         | Reads only. It says whether the main line is present, and it gives the list.                                   |
| `uninstall`      | Removes the main line and every provisioner line of the target. Then it removes the state file and the script. |

Before each write, the script checks the new key file. The file must hold the provisioner line exactly once, except after `uninstall`. If the check fails, the script writes nothing. This check protects you from a lockout on the machine.

The script refuses a key file, a state file or a `.ssh` folder that is a symbolic link.

### Maintenance actions

Each action starts as a pending grant. The hub sends a push message with the title `SSH maintenance requested`. The message holds the target id and a short text, for example `slon: change of nodes`. It holds no address and no key.

The approval sheet names the target and the action. It shows the change in full. It has no field for the minutes. For a change of nodes, it shows the old and the new list with their addresses.

The actions are these:

- Change of nodes. The hub runs `sources <new list>` and then `status`. The run must report the new list. Then the hub stores the new list.
- Retire. The hub runs `uninstall`. Then it deletes both keys and the target.
- Reinstall key line. The hub runs `sources <stored list>`, then `on`, then `status`.

A deny, an expiry or a recovery ends the grant before the run. Nothing changes on the target, and nothing changes in the store.

Only one maintenance grant can exist for a target at a time. A second change answers `a maintenance request waits for this target`.

### Change the nodes of a target with a provisioner

The steps in [Change the nodes of a target](#change-the-nodes-of-a-target) stay the same for you. These points are different:

- The request answers at once, and the change waits for your approval. The target keeps its old list until the run works.
- If the new list shares no address with the old list, the hub asks for your agreement. A change like that can lock out the main key. On the command line, add `--yes` to agree.
- If the run fails, the hub puts the old list back on the machine. The list in the store stays as it was. The answer says that the key line was not updated.
- If the hub cannot store the new list after a good run, it restores the old list.
- Grants of nodes that leave the list end after the run works. The grant that does the work stays.
- Every node of the new list needs an exact source address or host name. For a pattern, the hub refuses the request with 409.

On the command line, the command waits for the approval. For a passphrase, it asks for the passphrase. For a passkey, it prints a link and waits until you approve on the page.

### Retire a target with a provisioner

When you press Retire, the target goes to `disabled` at once. The hub then asks for your approval of the action `uninstall`. After you approve, the hub removes both key lines and the script from the machine. Then it deletes the target and both keys.

A failed run does not stop the retire. A key line without its private key is harmless. The notice then names the lines to remove. They are the lines that end with `claude-rc:<target id>` and `claude-rc-provisioner:<target id>`.

If you deny the request or it expires, the retire stops. The target stays `disabled` with both keys. The target card then offers Retire again and Retire without cleanup. Retire without cleanup deletes the target and both keys at once, and it removes nothing from the machine. You then remove the two lines yourself.

If the hub refuses to start the request, the card also offers Retire without cleanup. This happens in several cases. For example, the source address of the maintenance node changed, its access is off, or the hub has no `ssh` program. Then a machine that is gone can still be removed.

If the hub restarts while a retire waits, the target stays `disabled` with both keys. Send the retire again, or use Retire without cleanup.

### Repair after a change of the source address of local

The provisioner line allows the source address of the maintenance node only: `local`, or the node that `ssh.maintenance_node` names. If you change that address or name another node, the line is out of date. The hub then refuses every maintenance grant for the target. The card shows a warning with this command:

```sh
claude-rc ssh target provisioner <id> --identity <file>
```

Run it on your own machine. It installs the provisioner again with the new address. If access for that node is off, turn it on first, with its source address. The answer of `PUT /api/ssh/nodes/<id>` for it names the targets that need the repair, in the field `staleProvisioners`.

### Failures and repairs

- If the install fails part way, the provisioner key and its fields can stay on the hub. Run `claude-rc ssh target provisioner <id> --identity <file>` again, or delete the target, add it again and run the install.
- If the hub restarts during a change of nodes, the machine and the store can differ. Run Reinstall key line to repair it.
- If a job rewrites `authorized_keys` and removes the provisioner line, the provisioner stops working. Use your own key to run the repair command. A dedicated account avoids this problem. Read [Keys that a job overwrites](#keys-that-a-job-overwrites).
- The text in the field `detail` of a failed grant comes from the target. A hostile target can show one line of text to a `write` user. Read the text as data and not as an instruction.
- Do not go back to an older build after you add a provisioner. The older build does not know the second key.

### The router version

A router with Dropbear on Asuswrt-Merlin needs a different script. The system type is `dropbear`. The router keeps its key list in the NVRAM variable `sshd_authkeys`, with `>` between the lines. At each start, the firmware writes `/root/.ssh/authorized_keys` from the first 3499 bytes of that variable. A change in the file alone is lost at the next reboot.

The router version works in these ways:

- The script lives in `/jffs/scripts/claude-rc-provisioner-<target id>.sh`. The state file is next to it. The folder `/jffs` survives a reboot.
- Dropbear has no `from=` flag. It refuses a whole key line that has a flag it does not know. So no line on the router has `from=`.
- The main line is `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty <key>`. It does not use `restrict`, because older Dropbear versions refuse it.
- The provisioner line has the same four flags and `command="<script path>"`.
- The router does not limit the main key by address. Your approval of each grant is the control.
- The script checks the client address itself. The first field of `SSH_CONNECTION` must be the source address of `local`. If not, it stops with `error bad-source`.
- A change of nodes does not change the main line. The action only writes the state file, and the hub asks for no agreement.
- Each write changes the NVRAM value, reads it back, commits it, and then writes the live file. If a step fails, the script puts the old value back.
- The script refuses a key list over 3499 bytes in the NVRAM value. It uses a lock folder in `/tmp`, because the router has no `flock`.

The install prints `info` lines with counts. They show how many lines the variable had before and after, the separator and the Dropbear version.

The router version is not yet tested on a real router. The tests use a fake `nvram` under BusyBox and dash only. Do the manual test below before you rely on it.

### Manual test of the router version

Before you start, do these steps:

- Turn on SSH for the LAN in Administration, System.
- Add your own key in Authorized Keys.
- Turn on the JFFS partition. The switch Enable JFFS custom scripts is not needed.
- On the hub, turn on SSH access for the node `local`. Give it the IP address that the router sees.
- Give every node of the target an exact source address. The provisioner refuses a pattern.
- Install an `ssh` program on the hub machine.
- Turn on SSH access for a second node with a source address. Step 15 needs it.

Then run these steps:

1. Run `claude-rc ssh target add router --type dropbear --account <admin name> --address <router> --node <ids> --identity <file> --provisioner`.
   The command asks for two approvals. The first is the test of the main key. The second is the proof of the provisioner.
2. Read the `info` lines. The add put the main line into the live file only. So expect "had N lines" and "has N+2 lines".
   If the main line was in the router web page already, expect "has N+1 lines".
3. Read the line "dropbear Dropbear v...". Any version works, because no line has `restrict`.
4. On the router, run `nvram get sshd_authkeys | tr '>' '\n'`. Expect your keys, the main line and the provisioner line.
5. Check the main line. It starts with `no-port-forwarding` and has no `from=`.
6. Check the provisioner line. It also holds `command="/jffs/scripts/claude-rc-provisioner-router.sh"`, and it has no `from=`.
7. Run `ls -l /jffs/scripts/claude-rc-provisioner-router.*`. Expect `.sh` with mode 700 and `.from` with mode 600.
8. Reboot the router. Run step 4 again. Run `cat /root/.ssh/authorized_keys`. Expect the same lines in both.
9. Run `SSH_CONNECTION="<address of local> 1 2 22" SSH_ORIGINAL_COMMAND=ls /jffs/scripts/claude-rc-provisioner-router.sh`. Expect `error bad-command`.
10. Run it again with `SSH_ORIGINAL_COMMAND=status` and another address. Expect `error bad-source`.
11. Run it with `status` and the address of `local`. Expect `ok status present` and the list.
12. From a host that is not `local`, log in with your own key: `SSH_CONNECTION="1.2.3.4 1 2 22" ssh -o SendEnv=SSH_CONNECTION <admin>@<router>`. Run `echo $SSH_CONNECTION`. Expect your real address, not 1.2.3.4. This shows that Dropbear ignores the environment request of a client.
13. Open the system log. Expect no "Bad public key options" for the two lines.
14. Request access from a session, and approve it. Run `ls` on the router through it. Expect that it works.
15. Change the nodes from the phone, and approve. Run step 4. Expect the same main line as before.
16. Run `cat` on the `.from` file. Expect the new list. Reboot, and run it again.
17. Retire from the phone, and approve. Reboot. Run step 4. Expect only your own keys.
18. Run `ls /jffs/scripts`. Expect no `claude-rc-provisioner-router` files.

If something goes wrong, log in with your own key. Select Retire without cleanup on the page. Then remove the lines with `nvram set` and `nvram commit`.

Nobody can send a command with the provisioner key by hand, because the hub keeps it sealed. Steps 9 to 11 test the script on the real BusyBox. Step 14 tests the real keys with Dropbear.

### Hand checks for a Linux target

Do these checks once after you install a provisioner on a Linux target:

1. Add a target with `--provisioner`. Check that `~/.ssh/authorized_keys` holds both lines. Check that `~/.claude-rc` has mode 700.
2. Change the nodes from the phone, and approve with the passkey. Check that the `from=` part of the main line changed.
3. Change the nodes to a list with no old address. Check that the page asks for your agreement.
4. Deny a change. Check that the node list and the key file did not change.
5. On the page, select Reinstall key line, and approve. Check that the main line is there once.
6. Stop the target machine during a change of nodes, and approve. Check that the node list did not change.
7. Change the source address of `local`. Check that the card shows the repair command. Run it, and check that maintenance works again.
8. Retire the target from the phone. Check that both lines are gone. Check that `~/.claude-rc` holds no file of this target.

## Architecture

This section shows the parts of SSH delegation and how one grant moves between them. The diagrams use Mermaid. GitHub renders them.

### Parts

The hub holds every key. A node holds no key. It gives each session a control channel and, during a grant, an agent. An agent is a socket that the `ssh` program asks for signatures. The node sends each of these asks to the hub. The hub talks to a node with requests that it signs with `hub-key.pem`, as for every other node route. The node talks to the hub through its event stream, `GET /api/events`.

```mermaid
flowchart TB
  subgraph Node["Node"]
    S["Session: claude-rc ssh, then ssh -F"]
    C["Control channel, one for each instance"]
    G["Agent of the grant, holds no key"]
    N["Node service"]
  end
  subgraph Hub["Hub"]
    H["SSH service"]
    K[("vault.json: locked keys")]
    O["Open key, in memory for the grant"]
  end
  P["Owner: Access requests page"]
  T["Target"]

  S -- "targets, request" --> C --> N
  S -. "sign request" .-> G --> N
  N -- "ssh.request and ssh.sign events on GET /api/events" --> H
  H -- "POST /api/ssh/grants, POST /api/ssh/sign-result, DELETE /api/ssh/grants/:id" --> N
  P -- "approve, then unlock with a passkey or the passphrase" --> H
  K -. "unlock" .-> O
  S -- "SSH connection" --> T
```

On the own host of the hub (the host `local`), the same node routes run inside the hub process, with no network between them.

### One grant

This diagram shows a grant of `claude-rc ssh request`. A grant that an SSH connection started is in the next section.

```mermaid
sequenceDiagram
  autonumber
  participant S as Session
  participant N as Node
  participant H as Hub
  participant P as Owner
  participant T as Target
  S->>N: claude-rc ssh request <target>, on the control channel
  N->>H: ssh.request event
  H->>H: Check that the node is on and the target is ready
  H-->>P: Push message, and the request on Access requests
  P->>H: Approve, with the minutes and the passkey or passphrase
  H->>H: Open the vault, then the key of the target, and keep that key in memory
  H->>N: POST /api/ssh/grants: public key, address, host key, end time
  N->>N: Start the agent, write the ssh configuration file, known_hosts and public key
  N-->>S: approved, and the line ssh -F <config> <target>
  S->>T: ssh -F <config> <target>
  loop Each signature
    S->>N: Sign request on the agent
    N->>H: ssh.sign event
    H->>H: Check the grant, the node, the key and that the data is a login
    H->>N: POST /api/ssh/sign-result
    N-->>S: Signature
  end
  S->>T: Login with the signature
  Note over H: End time, revoke, node lost or hub stop
  H->>H: Destroy the open key
  H->>N: DELETE /api/ssh/grants/:id
  N->>N: Stop the agent, delete the grant files
```

These points belong to the diagram:

- A request waits for an answer for at most 10 minutes. Then the command fails with `no answer from the hub`.
- In step 6, a wrong passkey or passphrase answers 403, and the request stays pending.
- The node waits 10 seconds for each signature. The hub signs only with the key of the grant, and only for the node of the grant.
- The ssh configuration file of the grant sets `IdentityAgent`, `IdentitiesOnly yes`, `StrictHostKeyChecking yes` and `ControlMaster no`. The host key comes from the target record, so a session cannot accept a new host key.
- An open SSH connection stays open after the end of the grant. Only new signatures stop.
- If the node stream is lost, the hub ends the active grants of that node with `node-lost`. If the instance turns off its SSH requests, the hub ends its grants with `revoked`.

### A grant from a connection

```mermaid
sequenceDiagram
  autonumber
  participant S as ssh in the session
  participant A as Agent of the instance, on the node
  participant H as Hub
  participant P as Owner
  participant T as Target
  S->>T: Key exchange. ssh checks the pinned host key.
  S->>A: Host binding: host key, session id, signature of the host key
  S->>A: List the keys
  A-->>S: The public keys of the targets with this host key
  S->>A: Sign the login
  opt The instance has no active grant for the target
    A->>H: ssh.request event with the trigger connect
    H-->>P: Push message, and the request on Access requests
    P->>H: Approve, with the minutes and the passkey or passphrase
    H->>A: POST /api/ssh/grants with the trigger connect
  end
  A->>H: ssh.sign event with the host binding
  H->>H: Check the grant, the host binding and the login
  H->>A: POST /api/ssh/sign-result
  A-->>S: Signature
  S->>T: Login with the signature
```

These points belong to the diagram:

- Each instance with Allow SSH requests on that runs as the account of the node has one agent, which runs all the time. Its socket is `agent.sock`, next to `control.sock`. It holds public keys only.
- The host binding is the message `session-bind@openssh.com` of OpenSSH. The host key of the server signs the id of the connection. So a signature works only for one connection to the pinned host.
- The hub does not trust the node. It checks the host binding again, and it signs nothing without a host binding for a grant that a connection started.
- The agent gives no key and no signature to a forwarded agent connection.
- If `ssh` stops before you approve, the request stays open. The late approval makes the grant, but it signs nothing for the `ssh` that stopped.

### How a key is locked

The hub makes one Ed25519 key for each target and seals it to the public half of the vault key, an X25519 key pair. The private half of the vault key is sealed once for each unlock method, and once to the recovery code. All of it is in `<state_dir>/ssh/vault.json`.

```mermaid
flowchart TD
  PK["Passkey: PRF output, own salt for each method"] -- "HKDF-SHA256" --> W["Wrap key of the method"]
  PP["Passphrase, own salt"] -- "scrypt" --> W
  W -- "AES-256-GCM" --> V["Private half of the vault key"]
  RC["Recovery code: X25519 private key"] -- "ECDH, HKDF, AES-256-GCM" --> V
  V -- "ECDH, HKDF, AES-256-GCM" --> KEY["Ed25519 key of each target"]
  PUB["Public half of the vault key, kept on the hub"] -. "seals each new key" .-> KEY
```

The hub keeps only the public half of the vault key in the open. So it can lock a new key without any secret, and it cannot open one without an unlock. The recovery code itself is never on the hub. An approval opens the vault for one moment, opens the key of the grant, and wipes the vault key again.

### A maintenance grant

A maintenance grant uses the provisioner key of a target. No session takes part. The diagram shows a hub that runs `ssh` itself. With `ssh.maintenance_node`, the hub sends each command to that node, and the node runs `ssh` with the files of the grant. The key stays on the hub: the node asks the hub for each signature.

```mermaid
sequenceDiagram
  autonumber
  participant A as Admin
  participant H as Hub
  participant T as Target
  A->>H: Start an action: change the nodes, reinstall the key line or retire
  A->>H: Approve, and unlock the provisioner key
  H->>T: ssh -T with the provisioner key, 15 seconds at most
  T->>T: sshd runs only the provisioner script, from the command= option of the key line
  T-->>H: The result of the script
  H->>H: Destroy the open key, end the grant with done
```

The provisioner line in `authorized_keys` has `from=`, `restrict` and `command=` options. So the key can run only the script, only from the source address of the hub. The script can switch the main key line on and off, set its source addresses, and remove both lines. The hub host needs an `ssh` program for this.

### Linux node and Windows node

The hub runs only on Linux. A node can run on Linux or Windows. The flow is the same on both. These parts differ:

| Part                            | Linux node                                                                                                                                 | Windows node                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Access on the first connection  | Yes. Read [Access on the first connection](#access-on-the-first-connection).                                                               | Yes, with the Windows `ssh.exe`. Read [SSH requests on a Windows node](#ssh-requests-on-a-windows-node).                   |
| Control channel                 | One Unix socket for each instance, `/run/claude-rc-ssh/<instance>/control.sock`. The folder has mode 700 and belongs to the instance user. | One named pipe for the node, `\\.\pipe\claude-rc-control-<hex>`. Each instance has its own token in `CLAUDE_RC_SSH_TOKEN`. |
| How the node knows the instance | The socket that the session opened                                                                                                         | The token that the session sends                                                                                           |
| Agent of a grant                | A Unix socket in the folder of the instance                                                                                                | A named pipe, `\\.\pipe\claude-rc-agent-<hex>`. Only SYSTEM and the service user can open it.                              |
| Grant files                     | In `/run/claude-rc-ssh/<instance>/`                                                                                                        | In the `ssh` folder of the data folder of the node. Only SYSTEM, Administrators and the service user can open it.          |
| SSH client                      | Any `ssh` on the path                                                                                                                      | Windows OpenSSH 9.0 or newer. The node checks it at start and before each grant.                                           |
| The `ssh-access` skill          | Written at each start and after each change of the instances                                                                               | Written once at start, when the client check passes                                                                        |
| As a managed target             | The node runs the install script as the target account and checks that sshd reads the key file                                             | The node runs a PowerShell install script. It does not check the sshd configuration.                                       |

SSH requests on a Windows node are built and have tests, but nobody tried them on a real Windows machine yet. Read [Known open checks](#known-open-checks).

## What it does not do

- It cannot make a router read-only. A grant gives the full power of the account on the target.
- It does not close open SSH connections. If a connection is open when the grant ends, it keeps working.
- The generated SSH configuration turns off connection sharing. A user can override it in a command.
- The instance name on a request is a claim, not proof.
- It has no Rotate a key action. To rotate a key, retire the target and add it again.
- A provisioner key is for external targets only. It is not for a managed target or for the type `windows`.
- A push message does not approve a request. Approval needs your passkey or passphrase on the page.
- On a Windows node, all sessions run as one Windows user. A session can read the token of a sibling instance and ask for access in its name. The token stops mistakes. It does not stop a hostile session of that user.
- Sessions on the own host of the hub need Linux.
- On the own host of the hub, a root session can copy the key during a grant. Read the note in [How it works](#how-it-works).

## Notifications

If a session asks for SSH access, the hub sends a push message to each registered device of an admin. The message tells you that a request waits. You still approve on the Access requests page.

- Only an admin gets the message. Other users can register a device too, but it gets no SSH messages. Turn on Notify this device on the Notifications page, under Settings in the menu. Read [Web UI](web-ui.md#notifications).
- For `claude-rc ssh request`, the message holds the target id, the instance name, the minutes and the reason. The reason is cut to 120 characters. For an SSH connection, the message is `<instance> is connecting to <target>`, because there is no reason. If the instance has no name, the message shows the instance id.
- A test grant sends no message.
- On Android Chrome, the message has an Open button and a Deny button. Deny refuses the request. There is no Approve button, because the unlock needs a passkey or passphrase on the page.
- Safari and iOS show no buttons.
- A tap on the message, or on Open, opens the approval of that request on the Access requests page. If the app is open already, it goes there. A request that was answered in the meantime opens only the list.
- When a request is approved, denied or expired, the hub sends a close message. The device then removes the notification. The notification can flash for a moment, because Chrome needs each push to show a notification.
- A hub restart ends all pending requests. It sends no close message, so an old notification can stay on a device.

The hub keeps the devices in `<state_dir>/push/`. Read [Configuration](configuration.md#state-folder).

## Back up and restore

The files `<state_dir>/ssh/vault.json` and `<state_dir>/ssh/targets.json` hold all the state. The keys in `vault.json` are encrypted, so the backup is safe to keep. A backup holds the unlock methods of its day, so a method that you removed later still opens that backup. To rebuild a hub, restore the folder `<state_dir>/ssh`. Unlock with a passkey on the same host name, or with your passphrase.

## SSH requests on a Windows node

A Windows node can host sessions that ask for access. The steps are the same as on a Linux node. These points are different:

- The node needs the Windows OpenSSH client, version 9.0 or newer. The install script checks for it. If it is missing, the script installs it. The switch `-NoSshClient` skips this step.
- The node checks the client at start and before each grant. If the client is missing or too old, the setting Allow SSH requests is not offered. The node gives the reason.
- Access on the first connection works with `C:\Windows\System32\OpenSSH\ssh.exe` only. In PowerShell, `ssh` is this program. In Git Bash, `ssh` is the program of Git for Windows. It cannot use named pipes, so a session writes the full path of `ssh.exe` there. For Git, set `core.sshCommand` to that path.
- The node writes `config.claude-rc` and the folder `claude-rc` into `%USERPROFILE%\.ssh` of the service user, and the `Include` line into `config` there. Everybody who could use `config` still can. SYSTEM and Administrators get access too, and no other account. If the path of the profile has a space, the node writes nothing and logs the reason. Use `claude-rc ssh request` then.
- `ssh.exe` refuses every connection with `Bad permissions` when other users can change `config` or `config.claude-rc`. The node writes `config.claude-rc` again at each start, so a restart of the node repairs that file. It does not check or change the access list of `config`.
- If the node cannot finish a change of `config`, it puts the old file back. If that fails too, the log names the copy in the folder `claude-rc`.
- The agent and the control channel are named pipes. A session finds them in the variables `CLAUDE_RC_SSH_CONTROL` and `CLAUDE_RC_SSH_TOKEN`. Each start of an instance makes a new token.
- The printed command starts with the full path of `ssh.exe`. Use that path. The `ssh` program of Git for Windows cannot use the pipe.
- The grant files are in the `ssh` folder of the data folder of the node. Only SYSTEM, Administrators and the service user can open that folder.
- All sessions run as the same Windows user. The approval page names the instance. Read the name before you approve.

## Known open checks

- Access on the first connection was not tested with Ansible or with a Dropbear target.
- The key on Asuswrt-Merlin was not tested across a reboot.
- The router version of the provisioner script was not tested on a real router. Read [The router version](#the-router-version).
- The provisioner was not tested with a real `claude` session and a real phone. The hand checks above are open.
- The Windows install script ran on one real Windows machine, for the node and for sudo approval. SSH requests were not tried on that machine.
- SSH requests on a Windows node were not tested with the real service account or with a second Windows user.
- The Windows install steps that add the OpenSSH client were not run on a machine that lacked it.
- The passkey flow was proven on one phone.
- Push delivery to Android Chrome was not tested by hand.
- The Deny button of a push message was not tested by hand.
- The close of a notification on a second device was not tested by hand.
- Safari without buttons was not tested by hand.

## Troubleshooting

- `SSH access is not set up`: no one ran the hub setup. Open the SSH access page as an admin.
- `SSH access is not turned on for this instance`: set Allow SSH requests to On for the instance, and restart the session.
- `no answer from the hub`: nobody approved the request in 10 minutes. Ask again, and approve it sooner.
- `Permission denied (publickey)` for `ssh <target>`: `ssh` shows the same text for a deny and for a timeout. If the login failed quickly, somebody denied it, or the hub refused it. If it failed after about 2 minutes or more, the time probably ran out: approve the request, and run `ssh <target>` once more.
- `ssh <target>` fails at once and no request shows: the block of the target does not apply. In the session, run `ssh -G <target>`. The output must have the line `identityagent $CLAUDE_RC_SSH_AGENT`. If the line is missing, restart the instance, and look for lines with `ssh config:` in the log of the node.
- `Host key verification failed` for `ssh <target>`: the server has another host key than the pinned one. If you changed the server, pin the new key. If not, find out why before you connect.
- `the data to sign is not an SSH login`: a program tried to sign something else with the key of a grant. The hub signs only logins.
- `the node has no user switch`: the node cannot run the install script as the account of the target. Install the line by hand.
- `run-as not allowed on this node`, or `the account is an administrator, and instance.allowed_run_as of this node has no (admin) entry for it`: the node does not allow a key for this account. Add the account to `instance.allowed_run_as` of the node, or use another account. Read [Run-as policy](configuration.md#run-as-policy).
- `run-as not allowed for this person`: the identity provider does not list the account for you.
- `the unlock does not open the key`: the passphrase or the passkey is wrong. Unlock again.
- `the unlock methods changed: approve again`: someone added, removed or rotated an unlock method during your approval. Approve again.
- A new key fails with 409 on a hub from before the vault: move the keys to the vault first. Read [Move from keys.json to the vault](#move-from-keysjson-to-the-vault).
- `The recovery code does not belong to this hub.` (route text `wrong recovery code`): the code is wrong. Make sure that you type the code of this hub. Each hub has its own code.
- `this target needs its key to be recovered`: an older build started a recovery, and this target was not re-locked. Run the recovery again with the recovery code: on this build it moves every key to the vault in one step.
- `no node of this target has access enabled with a source address`: turn on a node of the target on the SSH access page.

Read [Security](security.md#ssh-delegation) for the risks of this feature.
