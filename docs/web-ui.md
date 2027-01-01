# Using the web UI

The web UI is the main way to use Claude RC Launcher. It is made for a phone screen, and it also uses the extra width of a desktop screen. This page explains each screen.

An instance is one `claude remote-control` server that runs in one folder on one host. You open its sessions in the Claude app or on claude.ai. The launcher starts, stops and watches the server. It does not show the chat.

The screenshots use the dark mode of the Claude theme.

## Layout

![The instance list on a phone](images/screens/instances.png)

The header has two parts:

- The logo. Tap it to go back to the session list.
- The account menu. It shows your name and the Log out entry.

On a phone (480 px wide or less) the header is hidden to give the lists more room. The bottom bar has Sessions, and the menu sheet shows your name and has Log out. The thin line that shows a refresh moves to the top edge of the screen.

From 1024 px there is no top bar. The sidebar on the left has the logo, the pages, the Settings group, Refresh, GitHub and your name with Log out. The arrow button next to the logo, or Cmd+B or Ctrl+B, collapses it to icons. The app remembers the choice. The bottom bar is hidden, so the menu sheet does not open.

On a wider screen, the Sessions list, the Instances page and the Nodes page use a column of up to 1536 px. Their cards are in columns. The number of columns follows the width of the list:

| Width of the list  | Columns |
| ------------------ | ------- |
| Less than 640 px   | 1       |
| 640 px to 1023 px  | 2       |
| 1024 px to 1439 px | 3       |
| 1440 px or more    | 4       |

All cards in a row have the same height, and the buttons of each card are on its bottom edge. The other pages, and the page of one session, keep a column of 720 px.

The bar at the bottom has three buttons: Sessions, the Menu button in the middle, and Instances. The menu opens a sheet with these entries: Sessions, Instances, Nodes, Updates, Access requests (for an admin only), the Settings group, a link to the GitHub repository, and Log out with your name.

Settings opens and closes a group with four entries: Appearance, Notifications, SSH access and Phone app. Only an admin sees SSH access and Phone app. The group is open when one of its pages shows. In the sidebar that is collapsed to icons, Settings opens Appearance.

<img src="images/screens/menu.png" alt="The menu sheet" width="300">

From 640 px wide, the settings of an instance, the rule sheet and the SSH panels open as a panel on the right side. The page stays visible next to it. On a narrower screen, they slide up from the bottom.

To load the data again, pull the page down. The page does not reload. It asks the hub again for the data on the screen. A thin line under the header shows that a refresh runs. From 481 px wide, a Refresh button in the header does the same.

You can install the page as an app (a PWA, a web page that runs like an app). In the browser menu of your phone, choose "Add to Home screen" or "Install app".

What you see depends on your role. A `read` user sees the lists, logs and files, but no buttons that change something. Read [Roles](authentication.md#roles).

## Sessions and the node filter

The Sessions view is the first page. It lists the sessions of every instance on every host. Running sessions come first (busy before idle), and the other sessions follow, newest first. Each row shows the name of the session, its state, the host and the instance, and the details.

Each row has an icon before the name. It shows how the session started. Hold the pointer over it to read the word, or let a screen reader say it. The session view shows the same icon and the word.

- A server icon means a server session, one that a `claude remote-control` server created.
- A stack icon means a background session.
- A terminal icon means a terminal session.
- A code icon means a script.

An older node does not send the origin. Its rows have no icon.

A session with Remote Control shows a computer icon with a status dot. Every server session shows it. If the session is not running, the dot is gray.

If Claude knows the claude.ai address of a session, the card has an "Open in Claude" button in the strip at its bottom. The session view has a link with the same words. Both open the session on claude.ai in a new tab. Every role sees it.

The first line of a card shows the short session id. At its right end, the line shows the memory of a running session and then the age of the last activity, for example `2h ago`. Tap the age to see the date and time.

A writer sees an info button on a row that has no play and no stop button. A tap shows one sentence that says why:

- A server session that is not running gets `Its server starts it when you open it in the Claude app.`
- A terminal session with Remote Control gets `It runs in a terminal. Stop it there.`
- Any other session gets `This session has no action here.`

The session view shows the same sentence in the place of the buttons.

If you have more than one host, a Nodes button shows above the list on the Sessions view and on the Instances view. It says "Nodes" when no host is selected. Otherwise it says "Nodes: " and the name of the one selected host, or a count such as "Nodes: 2 of 5". A tap opens a menu with a checkbox for each host. The menu stays open while you tick hosts, and it scrolls if the list is long. "All nodes" clears the selection. With no host ticked, the views show all hosts. The tab keeps the selection, and both views use it. Each host has a status dot: green for ok, yellow for restarting, and red for a host that does not answer. Such a host stays in the menu.

The Sessions list has two more buttons to the right of the text filter. On a phone and in the narrow list beside an open session, the Nodes and Instances buttons have the first row, and the text filter and these two buttons have the second row. The filter button (a funnel) opens a menu with two parts. Status has Busy, Idle and Offline. Type has Remote control, Server, Background, Terminal and Script. A session must fit at least one ticked choice in each part that has a tick. "Clear filters" removes all ticks. A session from an older node has no origin, so it fits only "Remote control" (when it has that flag) and never a Server, Background, Terminal or Script choice. The sort button (two arrows) opens a menu with "Recent activity" and "Memory, highest first". A session with no memory number, for example one that is not running, goes last. The same menu has the switch "Group by node and instance". When you turn it off, the list is one grid in the chosen order, and each card shows its node and instance. By default, the list is grouped and sorted by recent activity with running sessions first. A dot on a button shows that its choices are not the default. The tab keeps all of these choices.

The Sessions page does not poll. When it opens, it opens a sessions stream (a server-sent event stream) to the hub. The stream sends the stored lists at once, and then each change as it happens. A session that starts, ends or turns busy shows up within seconds. A pull to refresh reads the list from the hub again. A return to the tab does not, because the stream keeps the data.

If a host gives no rows, a note above the list names it. This way a missing host is not mistaken for "no sessions". The note says:

- "not answering" for an offline host.
- The error text for a host with an error.
- "no session files on this node" for a host that cannot list sessions.
- "loading" for a host that has not sent its first list yet.

A tab that is not visible drops its streams. If the tab stays hidden for 30 seconds, the app closes them. A quick switch to another tab does not close them. When the tab is visible again, the app opens the streams again, and each new stream starts with a full list. The rule follows the visibility of the tab, not the focus of the window. A window that you can see next to another one keeps its streams. Read [Sessions and files](#sessions-and-files) for what you can do with one session.

## Instances

Each card of a running instance shows its memory, for example `1.2 GB`. It is the memory of the processes of the instance, with its background sessions. File cache is not counted, so the number is lower than the one that `systemctl status` shows. The Claude daemon itself counts for no instance.

The list does not poll. The hub sends each change over a stream. For a node that is older than the hub, the page reads the list every 30 seconds, with no memory.

The Instances view has two modes. From the bottom bar it is global: the title is "Instances", the node filter shows, and the view lists the instances of the selected hosts. If more than one host shows, each host has a heading below the title. From the Nodes page it shows one host: the title is "Instances on <host>", there is no node filter, and "+ New" starts on that host. If you have more than one host, the New dialog starts with a Node field. If exactly one host is ticked, or you opened one host from the Nodes page, the dialog starts on that host. Each card shows:

- The name of the instance. This is the `--name` that the Claude app shows.
- The folder.
- The run-as user, and the time since the start.
- A status dot. Green is running, gray is paused, and red is failed.

The row of buttons on each card:

| Button            | What it does                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------- |
| Sessions          | Opens the [sessions](#sessions-and-files) of the instance.                                |
| Permissions       | Opens the [permission rules](#permissions) of the user of the instance.                   |
| Pause             | Stops the server and keeps the instance. A paused instance does not start after a reboot. |
| Resume            | Starts a paused instance again.                                                           |
| More (three dots) | Opens the menu of the instance.                                                           |

The More menu of each card:

| Item     | What it does                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------- |
| Logs     | Opens the last lines of the journal of the instance in a dialog. A `read` user also has this item. |
| Restart  | Stops and starts the server. It asks you first. A paused instance has no Restart.                  |
| Settings | Opens the [settings](#instance-settings) of the instance.                                          |
| Stop     | Removes the instance.                                                                              |

Stop removes the instance. On Linux, the node runs `disable --now` and deletes the unit file. The instance does not come back after a reboot. Stop asks you first. Stop does not delete the folder or the sessions.

A Windows node has no pause. Its instances run while the node service runs.

Logs in the More menu opens a dialog with the last 100 lines of the journal. On a phone the dialog fills the screen. On a larger screen it is in the middle of the screen. The log text is in a box that scrolls. The dialog reads the logs again each time that you open it. To close it, tap the arrow before the title or press Escape.

<img src="images/screens/instance-logs.png" alt="The logs of an instance in a dialog" width="300"> <img src="images/screens/instance-menu.png" alt="The More menu with Logs, Restart, Settings and Stop" width="300">

The Sessions and Permissions buttons show their names on a phone and in a grid with up to four columns. Hold the pointer over an icon button to see its name.

![The instance list in a desktop browser](images/screens/desktop.png)

## Start an instance

Tap "+ New". The "New instance" dialog opens.

<img src="images/screens/new-instance.png" alt="The New instance dialog" width="300">

1. If the host runs as root in system scope, choose the run-as user in "Run as". Otherwise the selector is hidden.
2. Go to the folder. Tap a folder to open it. The path at the top takes you back. The up arrow opens the parent folder.
3. To make a new folder, tap the folder button with the plus sign and type a name.
4. Optionally, type a name for the instance. The default name is `instance.name_prefix` of the host, followed by the folder name.
5. Tap "Start here".

The icon before each folder tells you what it is: a plain folder, a git repository with no GitHub remote, or a GitHub repository. A gray folder with a lock is not trusted by Claude Code for the selected user. You can still open it. The dialog then asks at once if you trust the folder, and "Trust and start" adds it to the trust list and starts the instance. Read [Trusted folders and the run-as user](configuration.md#trusted-folders-and-the-run-as-user).

The dialog also has the settings of the instance. Read [Instance settings](#instance-settings).

One folder has one instance, whatever the user. A second start in the same folder fails and names the user of the first instance.

## Clone a GitHub repository

<img src="images/screens/clone.png" alt="The clone panel with the repository list" width="300">

You can clone a GitHub repo into a folder on a host and start an instance in it. The host must be a Linux host.
Windows nodes do not support clone in this version.

### In the web UI

1. Choose "+ New". The "New instance" dialog opens. Open the folder where the repo must go.
2. Choose the blue "Clone with GitHub" button. For a host that cannot clone, the button is hidden. At the roots level
   the button is disabled, because the clone needs a parent folder.
3. Paste a link or `owner/repo`, or pick a repo from the searchable list. The list is grouped by owner.
4. The UI clones the repo, opens the new folder and starts the instance there. While the clone runs, the dialog
   locks its Close button.

After a successful clone, the node adds the new folder to the trust list of the run-as user. The instance then starts
without the trust question. Because of this, Claude Code reads project files such as `.claude/settings.json` hooks and
`CLAUDE.md` in the cloned repo without asking, so clone only repos that you trust.

If the list needs a GitHub login, the panel shows "Sign in to GitHub". The panel then shows a short code and a link.
Open the link on github.com and enter the code. A pasted link works without a login for a public repo.

### On the command line

```sh
claude-rc clone <repo> <parent> [--user <u>] [--name <n>] [--force]   # clone, then start, then print the instance id
claude-rc repos [--user <u>]                                          # your GitHub repos, grouped by owner
claude-rc gh-login [--user <u>]                                       # sign in to GitHub on the node
```

All three accept `--host <id>`. `clone` clones into a new folder in `<parent>` and then starts an instance in it.
`--name`, `--user` and `--force` work as they do for `start`. If the start fails, the CLI prints the path of the cloned folder.

- If no GitHub login exists, `repos` stops with `GitHub login required. Run "claude-rc gh-login"`.
- `gh-login` prints `Open <url> and enter the code <code>`, waits, and prints `signed in`.
- If the node is too old to clone, or is a Windows node, the CLI stops with `this host cannot clone. Update the node.`

The repo argument can be any of these:

- A `github.com` link, with or without `.git`, with a trailing slash, with extra path parts or with a query.
- `owner/repo`.

The node rejects other hosts, SSH addresses and links with embedded credentials. It also rejects `http://` links and
`www.github.com` links. Use `https://github.com/...` or `owner/repo`.

### How it works

- The node that owns the folder runs the clone. It runs `git` as the run-as user of the instance.
- The clone goes into a new subfolder. The folder is named after the repo and sits inside the folder you view.
- The node enforces its own `instance.roots`. The subfolder must not exist yet.
- The clone is a background job. The request returns at once, and the client polls for the result.
- A clone that runs longer than 10 minutes fails.
- If a clone fails, the node removes the folder that it created.
- If a clone succeeds, the node adds the new folder to the trust list of the run-as user before the job reports `done`.
  If that step fails, the clone still succeeds. The start then asks the usual trust question.
- The trust entry stays in the `~/.claude.json` of the user after you delete the folder. A later folder with the same
  path inherits it.
- A node older than this release still shows the trust question after a clone.
- The `origin` remote is the plain address `https://github.com/<owner>/<repo>.git`.

### Requirements on each machine

- `git` and `gh` must be on the `PATH` of the instance user. The node does not use its own environment.
  It runs both with `HOME` set to the home of that user and with a fixed `PATH`.
  For the configured `service_user`, the `PATH` is `instance.service_path`. Its default is
  `<service_home>/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`.
  For another user, the `PATH` is `<home of that user>/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`.
- If the clone runs as a different user from the launcher, `setpriv` (from util-linux) must be installed.
  If the launcher runs as root with a non-root `service_user`, the clone runs as that user. Then it needs `setpriv` too.
- Private repos and the repo list need a GitHub login for that user. A public repo needs no login.

You can log in in one of two ways. Run `gh auth login` on the machine as that user. Or use the launcher: the web
"Sign in to GitHub" button or `claude-rc gh-login`. The launcher runs `gh auth login --web`, a device login where you
enter a short code on github.com. It then runs `gh auth setup-git`, so that a later `git push` works.
`gh auth setup-git` edits the global git configuration of that user.

If `gh` keeps its token in a desktop keyring, the node cannot read the token. The reason is that `setpriv` starts
`gh` with no D-Bus session. The repo list then asks for a login. The login from the launcher writes the token to
`hosts.yml` in the `gh` configuration folder of that user. After that login, the repo list works.

### Limits

- Only the first clone exists. There is no pull, no branch switch and no delete.
- Only `github.com` works.
- A host in user scope runs the clone as the service user only.
- The repo list does not show repos where you are only an outside collaborator. You can still clone them by link.
- Windows nodes do not support clone. They answer 404 on the clone routes, so the web UI hides the button.
- While a clone runs, the node refuses to start an instance in that folder or below it. The answer is 409
  `a clone is still running in that folder`.
- If the node restarts during a clone, the client reports that it lost track of the clone. The partial folder stays on
  disk. Remove that folder before you clone the repo again.

## Instance settings

Open the More menu of a card and choose Settings.

<img src="images/screens/instance-settings.png" alt="The settings dialog of an instance" width="300">

Three settings control the server. Two control how it starts:

- "Create a session at start" (`createSession`). On is the default. The server makes one empty session at start, and it brings back its recorded sessions after a crash or a restart. Off starts the server with no session.
- "Session folders" (`spawnMode`). "Same folder" is the default: every session works in the same folder, so two sessions can change the same files. "Worktree" gives each new session its own git worktree (a separate checkout of the same repository). The folder must be a git repository.

A third setting, "Allow SSH requests" (`sshRequests`), is off by default. When it is on, a session of the instance can ask for SSH access with `claude-rc ssh request`. On a Linux node, a plain `ssh <target>` asks too. A Windows node offers it only when the node has a working OpenSSH client. Read [SSH delegation](ssh-delegation.md).

A fourth setting, "Allow sudo requests" (`sudoRequests`), is off by default. When it is on, a session of the instance can ask for one command as root with `claude-rc sudo`. You approve the command on the authentik page. On a Windows node, the command runs as `SYSTEM`, and the node refuses to turn the setting on until the `claude-rc-elevate` service runs. Read [Sudo approval on Windows](install.md#sudo-approval-on-windows).

Press Apply to save the change. If the instance runs, the change restarts its server. If the server does not stay up with the new settings, the node puts the old settings back and the dialog shows the reason. If the instance is paused, the change is only saved. It starts at the next resume.

The CLI page has the full rules: [Instance settings](cli.md#instance-settings).

## Recover sessions after a crash

If a server starts without `--no-create-session-in-dir`, its sessions survive a stop. This holds for a crash, an out-of-memory kill and a restart. When the server starts again, it runs one session. The other sessions have no process yet. When you open one of them on claude.ai, the server starts a process for it. This works for about four hours after the server stopped. The four hours come from the Claude Code documentation. The launcher does not test them.

To restart a server, open the More menu of the instance card and choose Restart. It asks you first. A paused instance has no Restart, so resume it first. Open the session on claude.ai after the restart.

If the setting "Create a session at start" is off, the unit has `--no-create-session-in-dir`. In that case claude.ai archives the sessions at each stop, and none of them comes back. A server with that flag also refuses to start while its folder holds a recoverable session. To recover sessions, turn the setting on in the settings of the instance. The change restarts the instance.

## Start a session in the background

A session that is not remote controlled has the action "Start in background with Remote Control". The action is a play button in the session view and on each row of the session list. If the session already runs, the button has a restart icon and the label "Restart with Remote Control". The node then runs the session as a Claude Code background session with Remote Control on. After that, you can reach the session from claude.ai or the Claude app. The session keeps its id and its history. You need the role `write`.

The action has two cases:

- The session is inactive. No process holds it. The node starts it at once and asks nothing.
- The session is active. A process holds it, and that process is not remote controlled. The dialog warns you first. The node must stop that process and start the session again. A reply in progress stops, and work that the process did not save is lost. If the session is busy, the dialog says so. Press "Stop and restart" to go on.

These sessions do not get the action:

- A session that a `claude remote-control` server created. Its id has `5` as the first digit of the third group. If you open such a session on claude.ai, its server brings it back. A second process for the same transcript competes with the server.
- A session that is already remote controlled.

Every other session gets the action. This includes an inactive session that had Remote Control before.

For a session that a process holds, the action always opens the restart dialog first. Without the restart from that dialog, the node answers 409.

The node needs the folder of the session to be trusted. If the folder is not trusted, the node adds it. A trusted instance folder covers the session folders below it.

### Platforms

On Linux, the node writes one persistent unit for each instance user. Its name is `claude-rc-daemon-<user>.service`. The unit has `KillMode=process`, so background sessions survive a node restart or an Update. When Claude Code updates itself, its daemon starts a new daemon and exits. The new daemon stays in the unit, and systemd starts the unit again after 5 seconds. Before each start, the unit runs `claude daemon stop --any --keep-workers`. This command stops the left-over daemon, and the sessions keep running. The daemon of the unit then takes over the sessions. At each background start, the node compares the unit file with the text that it expects. If the two differ, the node writes the new text and restarts the unit. The node also restarts the unit in two more cases. In the first case, the unit file is newer than the running daemon. In the second case, systemd needs a reload of the unit. At its own start, the node also refreshes the existing daemon units. If the node runs as root in system scope, it writes the expected text into each daemon unit file that exists. This applies only to the units of the service user and of the users of instances. A hub does the same. This step does not create, start or restart a unit. systemd uses the new text at the next start of the unit. The next background start also restarts the unit, because the unit file is then newer than the running daemon. The unit is the Claude Code daemon for all `claude --bg` work of that user on the host, not only for the sessions of the node. A node in user scope needs lingering for the instance user. If lingering is off, the action answers 501.

On Windows, no unit is needed. Claude Code starts its own daemon outside the agent service. Suppose the service account of the Windows node is an administrator. Then background sessions always run with the restricted token, also for `(admin)` instances. The reason is that one daemon serves the account.

### After a reboot

A reboot ends the background sessions. Afterwards, each one shows as inactive. Press the same action to start it again. It comes back with the same claude.ai URL and its history.

### Limits

- SSH delegation does not work in these sessions. The daemon is shared by all instances of one user, so a background session does not get the SSH control socket of an instance.
- After you run `claude stop` on a background session, claude.ai cannot reach it. It can reach it again after the next resume, for example with this action.
- On Linux, the restart of a live session needs the native install of Claude Code. Before the node stops a process, it checks that the program of the process is in the folder of the instance user's `claude` program. The node refuses a process of another install with 409.

## Stop a session

A live background session and a live server session have a stop button. The button is in the session view and on each row of the session list. You need the role `write`. There is no dialog before Stop. The transcript is kept. A reply in progress stops. The play button or the next use brings the session back. While a call runs, its button is disabled. After a success, the session list updates the row by itself.

These live sessions get a stop button:

- A background session. Its tooltip is "Stop this session".
- A session of a `claude remote-control` server. Its tooltip tells you that someone who opens the session starts it again.

A terminal session gets no stop button. That includes a terminal that resumed a session of a server. The same holds for a session that is not live.

What Stop does:

- For a background session, the node runs `claude stop`. The process ends, and claude.ai archives the session record. The transcript stays. Press play to start the session again. It comes back with the same claude.ai URL and its history.
- For a server session, the node ends its process. The server starts the session again the next time someone opens it or sends it a message on claude.ai. Only an archive on claude.ai keeps the session down, and the node cannot archive.

The session view shows the result in the same alert as the start button. The text is "The session is stopped." A server session adds a note that it starts again on the next use.

A start and a stop for the same session share one lock. If one of them runs, the other one fails with the text "Another action for this session is already running."

Stop works on one session. To end all sessions of a server, stop the instance.

## Sessions and files

Open Sessions in the bottom bar. The page lists the sessions that Claude Code recorded for the folders of all instances. Tap Sessions on an instance card to see only the sessions of that instance. This list reads that one node only, so another node that is down does not slow it. The heading then reads, for example, "Sessions: blog on hub", and the node filter and the node and instance on each row are left out.

<img src="images/screens/sessions.png" alt="The session list of an instance" width="300">

From 1280 px wide, the session list stays on the left when you open a session, and the session shows on the right. When you open a file, the file list stays on the left of the preview.

- The filter box finds a session by name, id, branch or folder. On a desktop screen, the / key puts the cursor in the filter. It does nothing while you type in a field or while a dialog is open.
- A session that runs now has a green dot on its icon. The desktop icon marks a Remote Control session.
- A session in a git worktree has a worktree icon. In the list, the icon is left of the branch, without the name. The details of a session also show the name of the worktree.
- The line under the name shows the short id, the last activity, the start time and the branch.

The name is the name that the Claude app shows. The node remembers the best name of each session, so a name survives a compact (a summary of the conversation that replaces it).

### Session memory and the process tree

The card of a running session shows its memory, for example `1.2 GB`. The session view shows the same number in its header. It is the memory of the session process and all processes that it started. The number updates while the list is open. It can take some seconds to show.

A session that Claude starts inside another session counts in both totals. So the totals of two cards can overlap.

The card and the session view of a running session have a "Memory" button. Every role sees it. It opens a dialog with the process tree. On a narrow screen the tree scrolls sideways, and the "Own" and "Total" columns stay in view. The dialog shows:

- Each row shows the process name, its target, its own memory ("Own") and the memory with all processes below it ("Total").
- Only programs that launch something else have a target, for example the script or package of `node`, `npx` or `uv`.
- The session process (`claude`) is not a row of the tree. It is the total line above it, for example "Total (claude)".
- The tree shows the processes that `claude` started. Their branches are closed at first. A branch that you open stays open after an update.
- When you open or close a branch, the rows that you see stay in place.
- Processes on one level are sorted by total, largest first.
- For a very large tree, the dialog says "Only the largest processes are shown."

The tree updates while the dialog is open. The app closes its stream when you close the dialog, or when the tab stays hidden, as for the [other streams](#sessions-and-the-node-filter).

If the dialog has no tree, it says why:

| Text                                       | Meaning                                                                                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Loading processes...                       | No sample has arrived yet.                                                                                                         |
| This session no longer runs.               | The session ended. The dialog stays open.                                                                                          |
| The node is offline.                       | The hub cannot reach the node.                                                                                                     |
| Update this node to see processes.         | The node is older than the hub. Its cards also show no memory.                                                                     |
| This node has too many open process trees. | A node serves 8 trees at a time. A place frees about a minute after another tree is closed. The open dialog tries again by itself. |
| The node could not read the processes.     | The read failed or took too long.                                                                                                  |

Users with the role `read` also see the process names and targets. The node never sends a full command line. It shows a target only if it fits strict rules, so many processes have none. The rules lower the risk of showing a secret, but they cannot remove it. Read [The process labels](session-files.md#the-process-labels).

### The session view and its files

Open a session to see two tabs: Files and Permissions. The Files tab has three views.

| View    | What it lists                                                                                                                                                                                                              |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Touched | Files that Claude wrote or edited with its file tools in this session.                                                                                                                                                     |
| Changed | Files that git shows as changed in the folder since the session started. This includes files that commands made. Git cannot tell who changed a file, so changes by you or by another session in the folder are listed too. |
| Folder  | Every file in the folder of the session. "Show hidden" also lists files whose name starts with a dot.                                                                                                                      |

<img src="images/screens/session-touched.png" alt="The Touched view" width="250"> <img src="images/screens/session-changed.png" alt="The Changed view" width="250"> <img src="images/screens/session-folder.png" alt="The Folder view" width="250">

Tap a file to open a preview. The name of the file is at the top. Tap it to see the path and the size. A path in the session folder shows relative to that folder. A long path stays on one line. It slides to its last character and back. A markdown file shows rendered, and the Source switch shows the text. A code file shows with colors, and the Wrap switch turns line wrapping on and off. Download gives the whole file.

<img src="images/screens/preview-markdown.png" alt="A rendered markdown preview" width="300"> <img src="images/screens/preview-code.png" alt="A code preview with colors" width="300">

These are the rules for the files:

You can look at the files of a session from your phone. On an instance card, choose "Sessions". The page lists the
sessions of that instance. Open one to see two tabs. "Touched" lists the files that Claude changed. "Folder" lets
you browse the session folder.

The list shows every session that Claude Code recorded for the instance folder. It includes work-tree sessions that
Claude Code files under `.claude/worktrees`. It also includes sessions that you started yourself in that folder.
A session that runs now shows a "live" badge with its status ("busy" or "idle"). If it uses Remote Control, it also
shows a "Remote Control" badge. A running session shows the name that the Claude app shows.

"Touched" lists files that Claude wrote or edited with its file tools. A file counts only when the write succeeded.
If the call was denied, failed or got no answer, the list shows the file as "not written" and does not open it.
Files that a command created do not appear. Use the "Folder" tab to find those files.

- The node reads files as its own service account. It can read only what that account can read.
- The node serves files inside a session folder. On each request it finds the folder again from the transcript.
  The real place of that folder must be inside the instance folder. If a link leads it out, the node refuses it.
- A touched file outside the session folder can also be opened. The node serves it only if its path is exactly on
  that session's touched list and the write succeeded. It refuses any other file outside the folder. It also refuses
  the file if its name or its parent folder is a link. The touched list comes from the transcript, so anyone who can
  write the transcript can add a file to it.
- The node never serves a file outside the session folder that has more than one hard link.
- The node never serves a file outside the session folder under `/proc`, `/sys`, `/dev` or its own state folder.
  On Windows it serves a file outside the session folder only by a drive-letter path. It refuses a network path
  (`\\server\share`) and a device path (`\\?\` or `\\.\`), because opening a network path can send the
  credentials of the service account to that server.
- The node reads transcripts from `<home>/.claude/projects` of the instance user. Claude Code deletes old transcripts
  after its cleanup period, so an old session disappears from the list.
- A markdown file (`.md` or `.markdown`) shows rendered, with headings, lists, tables, code blocks, quotes, links and
  task lists. A Source switch shows the plain text with colors instead. A file in a known language shows with colors,
  and a Wrap switch turns line wrapping on and off. Any other text file shows as plain text.
- The colors cover TypeScript, JavaScript, JSON, Python, shell, YAML, HTML and XML (also Svelte and Vue), CSS, SQL,
  Go, Rust, INI and TOML, diff, Dockerfile and Makefile. The detail is in
  [How session files work](session-files.md#how-the-web-preview-formats-a-file).
- The preview renders markdown up to 64 K characters. K is 1,024, and the count is characters, not bytes. A larger
  markdown file shows as plain text with a note. If rendering fails, or a small file is too complex (very deep nesting or thousands of elements), the file shows as plain text with a note.
  Code has no size limit below the 512 KB cut. The code view builds only the lines on the screen. Plain text up to 8 K characters, with no line longer than 2,000 characters, shows in a simple box. Any other plain text shows in the code view.
- A markdown file cannot run code or load anything from another site. Raw HTML in the file shows as text. An image
  shows as a link with its alt text and never loads. Only links that start with `http://`, `https://` or `mailto:`
  stay, and they open in a new tab. Code never goes through HTML.
- The libraries for markdown and colors load only when a preview opens.
- A text file shows its first 512 KB. A Download button gives the whole file. Any other file is a download.
- A download is a stream. The hub passes the bytes on and never holds a whole file in memory.

The preview has no editor, no line numbers, no search, no images, and no JSON or CSV views. A selection covers only
the lines that the view has built, so use Download to copy the whole file. Session files are not yet verified on
Windows nodes.

If a node has no session files, the web UI hides the "Sessions" button for its instances. The hub tells the web app this in the field `sessions` of the host list.

To learn how session files work inside the code, read [How session files work](session-files.md).

## Permissions

Claude Code asks for approval before it uses some tools. In a Remote Control session nobody is at the terminal, so a blocked call can stop the work until you answer in the app. The Permissions screens show the rules of Claude Code, show the calls that it blocked, and let you add a rule from your phone.

A permission rule has a list and a pattern. The lists are Allow, Ask and Deny. A pattern is a tool name with an optional specifier, for example `Bash(git status)` or `WebFetch(domain:github.com)`. The rules come from several settings files:

| File    | Badge   | Path                                                                                    |
| ------- | ------- | --------------------------------------------------------------------------------------- |
| User    | User    | `~/.claude/settings.json` of the run-as user. It applies to every project of that user. |
| Project | Project | `.claude/settings.json` in the folder. It is usually in git.                            |
| Local   | Local   | `.claude/settings.local.json` in the folder. It is usually not in git.                  |
| Managed | Managed | The managed settings of the machine. The UI shows them and does not change them.        |

A deny rule wins over an ask rule, and an ask rule wins over an allow rule, whatever the file.

### The Rules view

On a session, open Permissions, then Rules. The list shows every rule that applies to the session, in the order Deny, Ask, Allow. A badge names the file of each rule. The chips at the top filter by file. The X button removes a rule from its file. "Add rule" opens the rule sheet.

<img src="images/screens/session-permissions.png" alt="The rules of a session" width="300"> <img src="images/screens/permissions.png" alt="The Permissions page of an instance" width="300">

The Permissions button on an instance card opens the same list for the user settings file alone. Those rules apply to every project of the run-as user. The rules of a project are on the session screen.

### The Blocked view

On a session, open Permissions, then Blocked. The list shows the tool calls that Claude Code blocked in this session. Each row shows the command or the tool input, the tool, the time and the reason:

- "Needs approval": Claude Code asked for approval.
- "You said no": a person rejected the call.
- "Deny rule": a deny rule blocked the call. The row names the rule.
- A classifier or a safety check of Claude Code blocked the call.

"probably fixed" marks a call that a rule now allows. "Allow..." opens the rule sheet with a rule for that call.

<img src="images/screens/session-blocked.png" alt="The blocked calls of a session" width="300"> <img src="images/screens/rule-sheet.png" alt="The rule sheet" width="300">

### The rule sheet

1. Choose the file: User, Project or Local.
2. Choose the list: Allow, Ask or Deny.
3. Type the rule, or tap a suggestion. A suggestion marked "broad" matches more than the blocked call.
4. Read the line that names the rule, the list and the file. If the rule applies to every project of the user, a warning tells you so.
5. If you want the session to continue at once, leave "Tell the session to try again" on.
6. Tap Save.

The node writes the rule into the JSON file. It keeps the indent, the key order and the other keys. It writes as the run-as user. If somebody changed the file after the page loaded it, the save fails with "The file changed. Reload." and nothing is written. Each change writes an audit line on the node and on the hub. A change needs the `write` role.

"Tell the session to try again" sends a short fixed message to the live session through its local socket. The message names the list and the file, and does not contain the rule text. It works only for an Allow rule, only for a session that runs now, and only on Linux nodes.

## Hosts and nodes

A host is a machine that runs instances. The hub is the host `local`. A node is another machine that the hub controls. Read [Multiple hosts](multi-host.md).

The Nodes button above the Sessions and Instances lists selects the hosts that the views show. An offline host stays in its menu with a red status dot.

<img src="images/screens/nodes.png" alt="The Nodes page" width="300">

The Nodes page shows one card for each host:

- The badge "hub" or "agent" (a node).
- The versions of the service and of the `claude-rc` client on that machine. A yellow dot marks an old version.
- A status dot. If the host is offline, the card also shows the reason.
- Rename changes the display name. The id stays.
- Update updates that node. Read [Updates](updates.md).
- Show instances opens the Instances view for that host only. The title reads "Instances on <host>" and there is no node filter. The node filter of the other views does not change. A host that is not running shows a disabled Unavailable button.

## Access requests

An admin sees the entry Access requests in the menu. A badge on the entry counts the SSH and sudo requests that wait for you. The menu reads them every 15 seconds.

An admin first sees the card Sudo requests, only while a sudo request waits. Each row shows the node, the instance, the reason and the time left. Open goes to the authentik page, where you read the command and approve it. The page never shows the command. After you answer on the authentik page, authentik sends you back to Access requests, which shows the result at the top, for example `Request approved: The command will now run.` Dismiss hides it. Deny ends the request. The notification of a sudo request has the same Open and Deny buttons.

A request of a node that accepts only devices shows "Approve on your phone" in place of Open. Approve it on the device. Read [Signers](sudo-approval.md#signers).

While a device change waits, the card Sudo devices shows it, below the card Sudo requests. Each change has the heading Device change, the device name, the admin who started it and the nodes. An add shows the short fingerprint in large type and the warning "This lets the device approve every sudo command on these nodes". Compare the fingerprint with the phone. A removal says to also remove a lost phone on each node by hand if the hub can be compromised. Open goes to the authentik page, and only shows when a node of the change reports authentik. Otherwise the change shows "Approve on a phone that already approves sudo". Deny ends the change. Read [Device changes](sudo-approval.md#device-changes).

Below the card, under SSH requests, each SSH request shows the target, the node, the instance and the time. If a plain `ssh` started the request, it also shows "Started by an SSH connection." A pending request has Approve and Deny buttons. An active grant has a Revoke button. While the page is open, the SSH requests refresh every 5 seconds. The Sudo requests card refreshes every 5 seconds while it shows a request. If SSH access is not set up, the page shows a button that opens the setup.

## SSH access

An admin opens SSH access from Settings in the menu. Read [SSH delegation](ssh-delegation.md) for the whole setup.

On the first visit, the page asks you to choose the first unlock method, a passkey or a passphrase. It then shows the recovery code once. After the setup, the top of the page shows how many unlock methods and nodes the hub has, and the button Lost every unlock method? Recover. Read [SSH delegation](ssh-delegation.md#recover-with-the-recovery-code).

A hub from before the vault shows its one unlock method there instead, with Check my passkey for a passkey. Its recovery button is Lost your passkey? Recover, or Forgot your passphrase? Recover. An admin also sees a banner with the button Move the keys. It asks how to open the old keys: with the passkey (one tap for each key, and one more), the passphrase, or the recovery code. Read [Move from keys.json to the vault](ssh-delegation.md#move-from-keysjson-to-the-vault).

Below them are sections that open and close: Targets, Nodes, and on the vault Unlock methods. The browser remembers which sections you opened or closed. On the first visit, Targets is open and the others are closed.

- Targets. Each target shows its state: `draft`, `ready` or `disabled`. The buttons are Continue setup, Disable, Enable, Edit nodes and Retire. Edit nodes needs the `admin` role. It lists the nodes with access turned on. After you press Save, an external target without a provisioner shows the new key line with a Copy button. Install it in place of the old line. A `dropbear` target is an exception: its line has no address limit, so the page says that the line stays the same. A managed target gets the new line from the hub. A target with a provisioner waits for your approval. Read [Provisioner key and maintenance](#provisioner-key-and-maintenance). A retire deletes the target. A notice then tells what happened to the key line on the machine.
  - Add target. This opens a wizard with these steps: the form, the key, the host key, the install and the test. The key step needs no unlock. The form has an optional Key file field for a managed target of the type `linux` or `synology`. For `linux`, an empty field gives `authorized_keys.claude-rc`. Type `authorized_keys` to use the main file. For `synology`, an empty field gives `authorized_keys`. On the Test step, the wizard can show a note about the sshd check. Read [SSH delegation](ssh-delegation.md#keys-that-a-job-overwrites).
- Nodes. A switch turns SSH access on for a node. Enter the source address that targets see when the node connects.
- Unlock methods. Each passkey and the passphrase has a row with its name, the day it was added and the day it was last used. A passkey row has Check my passkey. Add passkey registers a passkey on this device, asks for a test tap if needed, and then asks you to confirm with a method that you have. Add passphrase asks for the passphrase twice and one passkey tap. Remove asks for an unlock with another method. The last method has no Remove, and neither has the last passkey or passphrase while a phone app is left. A phone app has a row too. A phone that asks to join shows with its name, its code and a Confirm button: check that the phone shows the same code, then confirm with a method that you have. The list looks for waiting phones every 5 seconds. Read [Unlock methods](ssh-delegation.md#unlock-methods).
  A link to a target, for example from the command line, opens Targets. On a hub from before the vault, a recovery that an older build started can leave targets that wait for a re-lock. A banner then names how many. Its button opens the recovery flow, which moves every key to the vault.

Approve opens a sheet. The sheet shows the node, the instance, the target, the account and a warning about the power of the account. The instance name is a claim of the session. Set the minutes, from 1 to 480, and unlock. The sheet asks for a passkey first, and the browser offers every passkey of the vault. If the vault has a passphrase too, Use the passphrase switches to it.

### Provisioner key and maintenance

A target with a provisioner key shows a badge `provisioner` on its card. Read [The provisioner key](ssh-delegation.md#the-provisioner-key) for what the key does.

The page cannot install the provisioner, because the install needs your own key. The last step of the wizard shows the command `claude-rc ssh target provisioner <id> --identity <file>`. Run it on your own machine.

A change of nodes, a retire and Reinstall key line start a maintenance request. These parts of the page change for it:

- The target card shows a box with the text Waiting for your approval and the action. The box has an Approve button. The text says that nothing changed yet. Edit nodes, Reinstall key line and Retire are hidden while a request waits.
- On Access requests, a maintenance request has the badge `maintenance` and the action in place of the instance.
- The approve sheet is titled Approve SSH maintenance. It names the target and the action, and it has no field for the minutes. For a change of nodes, it shows the old and the new list with their addresses.
- The sheet warns: "It uses the provisioner key, not the key of a session. The change runs as soon as you approve." For a router, it says that the router does not limit the key by address. Your approval is the control.
- You unlock with a passkey or the passphrase, as for any grant. The hub opens the provisioner key and not the main key.
- If the run fails, the sheet shows the reason. The hub tries to put the old list back on the machine. If that failed too, the reason says so.

If the new list shares no address with the old list, Edit nodes shows a yes-or-no question. If you can still reach the target another way, answer yes.

The card has these extra parts:

- Reinstall key line puts the main line back. It asks for an approval. If a job removed the line, use it.
- If the source address of the node `local` changed after the install, a warning shows. It names the repair command. If access for `local` is off, a warning shows too.
- After you press Retire, the card waits for an approval. If you deny it or it expires, the card shows Retire again and Retire without cleanup. Retire without cleanup deletes the target and both keys. It removes nothing from the machine. Its question names the two lines that you must remove yourself.
- If the hub refuses to start the retire, Retire without cleanup also shows. This lets you remove a target whose machine is gone.

If the removal failed, a retire notice names both lines that end with `claude-rc:<id>` and `claude-rc-provisioner:<id>`.

A link with `provisioner=1` opens the card that makes the provisioner key. The key needs no unlock.

If a target has a pending maintenance request, the link `/settings/ssh?target=<id>` opens its approve sheet. The command prints this link for a passkey approval. Without such a request, the link opens the wizard.

Only an `admin` can use this page.

## Sudo devices

An admin opens Sudo devices from Settings in the menu. The page lists the devices that can approve sudo commands, such as phones. Read [Sudo approval](sudo-approval.md#device-changes) for the design.

Each device has a card with its name and its short fingerprint: the first 16 hex characters in four groups. The card has one row for each node with sudo, with the state of the device on that node:

- `applied`: the node reports the device in its list.
- `waiting`: the hub has not delivered the change yet, for example because the node is offline.
- `expired`: the change ended before the node got it. Add the device again to reach the node.
- `refused: <reason>`: the helper of the node refused the change. Read [Troubleshooting](sudo-approval.md#troubleshooting).
- `missing`: the node reported its list, and the device is not in it.
- `unknown`: the hub has no list from the node and no change of the device for it.

The page has no Add form. You add a phone from the Android app: open the Claude RC app on the phone, and on its This phone page press "Approve sudo with this phone". The app makes the key on the phone and sends it to the hub with `POST /api/sudo/devices`. The change then waits for approval. The page shows this hint above the device list, also when the list is empty. Other signers, such as the dev signer script, use the same route. Read [Add or remove a device](sudo-approval.md#add-or-remove-a-device).

When nodes miss a device because they got sudo devices after its add, the card has a button "Add to <nodes>". It begins an add for those nodes only, which waits for one approval. A node that trusts nothing that could approve the add is named under the rows: pin the phone there with the install options of sudo. Read [A node that misses a device](sudo-approval.md#a-node-that-misses-a-device). In the app, This phone shows the same button for its own phone.

Remove on a card asks for a confirmation. The question says to also remove a lost phone on each node by hand if the hub can be compromised, because a compromised hub can hold a removal back. Read [A lost phone](sudo-approval.md#a-lost-phone).

A change needs an approval. While one waits, the page says so and links to Access requests. The page refreshes every 5 seconds while a change waits or is not delivered to every node.

## Phone app

Open Phone app from Settings in the menu. The page links the latest release, where the Android app is published, and shows the address of the hub as a QR code for the app to scan. The app logs in through the hub, with the web login's client, so the identity provider needs no redirect for it. Read [Phone app login](authentication.md#phone-app-login). After the login, confirm the phone under SSH access, Unlock methods.

### Inside the phone app

The Android app shows this web UI in a full-screen web view. The web UI finds the app by a bridge object that the app gives only to the hub's own pages, never by the user agent. With no bridge it works exactly as in a browser. Inside the app:

- The Phone app page is This phone: whether the phone approves SSH requests, where its key lives, its notifications switch with a button Send a test notification, Join, Leave, and Log out of the app. The account menu has no Log out.
- Access requests shows Approve with this phone on a pending SSH request when the phone has joined the vault. The app loads the request itself, shows its own prompt, and signs after the screen lock. Other way opens the usual approval sheet. A notification link goes straight to the phone's prompt. Approve on the app's notification of a sudo request or a device change does the same (`/access?sudo-request=<id>` or `?change=<id>`): the phone's own prompt when it is a sudo device, otherwise authentik's page in a Chrome tab. A phone that has not joined, or that lost its key with the data of the app, shows a notice with the button Set up this phone. The usual Approve then shows only when the hub has a passphrase, because the app has no passkeys.
- This phone also adds the phone as a sudo device: "Approve sudo with this phone", then one more step. When a node has authentik, Approve with authentik opens the authentik page of the add in a Chrome tab and comes back to the app. Otherwise another phone that approves sudo approves the add on Access requests.
- On Access requests, a sudo request or a device change that the phone cannot sign shows Approve with authentik in place of Open: the authentik page opens in a Chrome tab, logged in for that step, and the tab goes back to the app when it ends. The add of this phone itself says so and has no Approve with this phone.
- Notifications points to This phone, because the app does not use web push.
- Passkeys do not work in the web view. SSH access shows Open in Chrome, which opens the same page in a Chrome tab, logged in for 15 minutes. That tab shows a bar with Back to the app. The passphrase still works inside the app, and a step that needs an unlock offers no passkey there.
- The test of a new SSH target unlocks with the phone's own key when the phone has joined the vault: the app shows its own prompt with the target and the node. A typed passphrase is used instead. An app from before this message asks for the passphrase.
- When a call gets 401, the web UI asks the app for a fresh session and tries the call once more. The event streams reopen after each fresh session.

## Notifications

Open Notifications from Settings in the menu. Every user has the switch Notify this device. The text below it says which messages you get: an admin gets SSH and sudo requests, and there are no messages for other roles yet. If you turn it on, the browser asks for permission to show notifications. The hub then sends the push messages for your role to this device. If you turn it off, the hub forgets the device. If the browser cannot do push, the page says so. If the permission is blocked, the page tells you to allow notifications for the site in the browser settings.

When the switch is on, an admin also sees Send a test notification. It sends a message to all of your devices, in the browser and in the phone app. If a device shows nothing within a minute, turn its notifications off and on again: that registers the device anew. Read [SSH delegation](ssh-delegation.md#notifications).

The device remembers your choice, in the local storage of the browser. Only the switch changes it. Each time you open the app with the choice on, the app registers the device with the hub again, which also tells the hub your role, and makes a new subscription when the browser lost it. So a device that the hub dropped comes back by itself. The app never asks for the permission on its own. When the choice is on but the browser does not allow notifications, a banner at the top of the app says so and links to the Notifications page. When the browser replaces the subscription, the service worker registers the new one. If the background worker of the app does not start within 10 seconds, the switch shows an error: close the app completely and open it again.

## Updates

The Updates page shows the versions of every machine, offers updates, and shows the output of an update while it runs. The History page lists the last updates of each machine with their output and the release notes. When a machine is out of date, a banner on the other pages says so, and its `View updates` button opens the Updates page. Release notes can require a tick or lock an update button. See [Release notes that gate an update](updates.md#release-notes-that-gate-an-update).

<img src="images/screens/updates.png" alt="The Updates page" width="300"> <img src="images/screens/history.png" alt="The History page" width="300">

Read [Updates](updates.md) for the rules.

## Appearance

The Appearance page has four color themes (Claude, Grape, Ayu and Tokyo Night) and three modes (System, Light and Dark). System follows the setting of your device. The browser stores the choice, so each device keeps its own choice.

<img src="images/screens/appearance.png" alt="The Appearance page" width="300">
