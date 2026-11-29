# Stop a session from the web UI, and the play button on the session list

Date: 2026-11-28. Builds on `docs/superpowers/specs/2026-11-28-background-remote-control-design.md` (the start action) and on branch `feat/background-remote-control-v034`.

## Intent

The owner can start a session in the background with Remote Control from the web UI. Now the owner also wants to stop one session from the web UI, from the session list as well as from the session view. Stop works on one session at a time. Stop on the instance already ends all sessions of a server, so this action never stops an instance.

## Goals

- A stop button on every live session that can be stopped: background sessions and the sessions of a `claude remote-control` server.
- The play button (the existing "Start in background with Remote Control" action) also on the session list, not only in the session view.
- Both buttons in the session list rows and in the session view.

## Non-goals

- Stopping a whole instance. The instance Stop does that.
- Stopping only the current reply of a session. No supported way exists for the node.
- Keeping a server session down. The server starts it again on the next use, and only an archive on claude.ai prevents that. The node cannot archive.
- Stopping a terminal session (a session that runs in someone's terminal), with or without Remote Control.

## What Stop does

The node decides from the live session file, not from what the web shows.

| Session | What the node does | Afterwards |
|---|---|---|
| Live background session (`kind: bg` in the session file) | `claude stop <short id>` as the instance user | The process ends. claude.ai archives the session record. The transcript stays. The play button starts the session again with the same URL and history. |
| Live server session (a version 5 id: the third group of the id starts with `5`. The session file also has `entrypoint: sdk-cli` and a `bridgeSessionId`) | SIGTERM to its process, then SIGKILL after 10 seconds, with the same identity checks as the restart in the start action | The process ends. The server logs `Session failed` and does not restart it. The next time someone opens or messages the session on claude.ai, the server starts it again with its history (tested 2026-11-28). |
| Any other live session (a terminal session, also one that resumed a version 5 id) | Nothing | 409 |
| A session that is not live | Nothing | 409 |

The identity checks are the ones that the restart in the start action uses: the process start time equals `procStart`, the process belongs to the instance user, and it is Claude Code (Linux: the real path of `/proc/<pid>/exe` is inside the folder of the real path of the user's `claude`. Windows: the process is `claude.exe` and the owner is the service account). On Linux, the signal goes out as the instance user through `asUser`, with `kill` from a fixed path. A live process without `procStart` gets 409.

## The node route

`POST /instances/:id/sessions/:sid/stop`, with no body.

| Condition | Answer |
|---|---|
| The process is gone | 200 `{ "stopped": true }` |
| The session is not live | 409 `This session is not running.` |
| A live terminal session | 409 `This session cannot be stopped from here.` |
| An identity check fails | 409 `The session's process changed. Try again.` |
| A start or a stop for the same session runs (start and stop share one lock per session) | 409 `Another action for this session is already running.` |
| The process is still live after the waits (15 seconds after `claude stop`, or 10 plus 5 seconds after the signals) | 500 `The session did not stop.` |
| `claude stop` fails | 502 `Claude Code could not stop the background session.` |
| A platform other than Linux and Windows, or an instance with no `claude` program | 501 `Background sessions are not available on this host.` |

The route writes one log line, `stop session=<id> status=<n>`, for every outcome.

## The hub route

`POST /api/hosts/:host/instances/:id/sessions/:sid/stop` and the same path under `/cli/api`. It forwards to the node, needs the `write` role, and writes an audit line like the start route, with `action=stop`. The hub waits up to 60 seconds. The Bun idle limit for this path must be above that wait, as for the start route.

## The session list data

The node adds one field to the live part of each session summary: `background: true` for a live session whose session file has `kind: bg`. Nothing else from the session file reaches the web. The web knows a server session from its id and from `live.remoteControl`. The node also checks the entrypoint, which stays inside the server.

## The buttons

The web shows the buttons only to a user with the `write` role.

- Play: as today. The rules of the start action decide it (`backgroundOffer`): no button for a server session or a session that already has Remote Control. A live session gets the "Stop and restart" warning first.
- Stop: on a live session with `live.background` true, and on a live server session.
- A live background session without Remote Control can show both play and stop.

Labels (exact):

- Play: aria-label and tooltip `Start in background with Remote Control`, icon `player-play`.
- Stop on a background session: aria-label and tooltip `Stop this session`, icon `player-stop`.
- Stop on a server session: aria-label and tooltip `Stop this session. It starts again when someone opens it.`, icon `player-stop`.
- No dialog before Stop. The transcript is kept. A reply in progress stops. Play or the next use brings the session back.

On the session list:

- The buttons go in the card's action slot (`Card.Action` in `web/src/lib/components/ui/card`). Today the whole card is one link. Buttons must not sit inside that link, so the card structure changes: the link must still open the session view from the rest of the row, and a click on a button must not open it.
- Follow the row-action pattern of `web/src/lib/features/instances/InstanceList.svelte`: icon buttons, one shared `ConfirmDialog` for the "Stop and restart" warning, and errors shown as alerts above the list.
- A button is disabled while its call runs.
- After a success, the sessions stream updates the row. The list shows no success text.

In the session view, the stop button sits next to the existing start button, with the same rules. It shows its result in the same alert as the start button. The success text is `The session is stopped.` for a background session and `The session is stopped. It starts again when someone opens it.` for a server session.

## Constraints

- All the platform rules of the start action hold. Commands run as the instance user, with `claude` from that user's install. A Windows admin service uses the restricted token. No `CLAUDE_CODE_*` variable from the node reaches Claude Code.
- Error texts are the fixed strings above. No command output, file content or socket path goes into a log line or an answer.
- The code follows `server/CLAUDE.md` (feature folders, file names, imports). The stop logic belongs with the start logic in `server/src/sessions/background/`.
- Docs and screen text follow the plain English rules of the project.

## Approaches

- A, chosen by the owner: one stop route on the node that decides by the session file. The summary gains `live.background`.
- B: one route per kind. More routes and tests for the same result, and the web must pick the route.
- C: the web decides, and the node runs the command. Ruled out, because with a stale list the node stops the wrong process. The node must decide from its own reading.

## Left to the builder

- How the card markup changes so that the row stays a link and the buttons are not inside it.
- How the stop code shares the identity checks and the lock with the start code, without duplication.
- Test names and test structure.

Calls made by the designer (not decided by the owner):

- The start action's lock text changes from `A start for this session is already running.` to `Another action for this session is already running.`, because start and stop share the lock. The start tests change with it.
- Stop has no dialog. The label of the server-session stop says that the session starts again on the next use.
- Terminal sessions get no stop button.

## Verified facts

- `claude stop <short id>` ends a background session, archives the claude.ai record and keeps the transcript. A later resume brings the record back (2026-11-27 and 2026-11-28).
- A server child is `claude --print --sdk-url .../cse_<id>`. Its session file has `kind: interactive`, `entrypoint: sdk-cli` and a `bridgeSessionId`. After a SIGTERM, the server logged `Session failed: Process exited with error` and did not restart it. claude.ai showed the record idle and disconnected. The next claude.ai message made the server start a new process for the same transcript, and the session answered (2026-11-28).

## Revision 2026-11-28: the list buttons through EntityCard

The owner wants the session list buttons built like the resume, restart and pause buttons of the instance list. The shared card component must support this.

What changes:

- A session row uses the shared `EntityCard` (`web/src/lib/components/EntityCard.svelte`), not its own card. `SessionCard` keeps its role as the row of the session list, but it renders `EntityCard`.
- Play and stop go in the `actionsEnd` snippet of `EntityCard`, as ghost icon buttons (`variant="ghost" size="icon"`). They use the aria-label and title pattern of the instance list. Nothing goes in `actions` or the overflow menu.
- `EntityCard` gains an optional `href`. With it, the title is a link to that address, and the link's overlay covers the whole card. The action strip sits above the overlay, so a click on a button never follows the link. A click anywhere else on the card opens the address. Without `href`, the card works as today. The instance list and the node list pass no `href`.
- The status dot and the Remote Control icon go in `status`. The node and instance line goes in `subtitle`. The details line (id, times, branch, work tree) goes in the card's content.
- If `EntityCard` has no buttons, it draws no strip. So a row with no button has no strip. This is the case for a reader, and for a session with no action.
- The `Card.Action` placement of the first version goes away. The "Stop and restart" warning, the disabled state while a call runs and the error alerts above the list stay as they are.
- The session view keeps its own buttons.

Approaches:

- A, chosen: `EntityCard` with an optional `href` and the buttons in `actionsEnd`. One card component and one button pattern for all lists.
- B: keep the own session card with `Card.Action`. The owner rejected it, because the lists then differ.
- C: wrap `EntityCard` in a link. A button inside a link is invalid HTML, and its clicks conflict with the link.

Left to the builder: how `EntityCard` places the overlay and the strip, and the tests. The real-browser click checks of the first version must pass again on the session list. They cover the title, the details line, the icon, empty space, play, stop and disabled buttons. The instance list must not change.

## Verified on Windows

On 2026-11-28 the owner checked KIRSTATION4 with Claude Code 2.1.332. All five server children had kind `interactive`, entrypoint `sdk-cli`, a `bridgeSessionId` and a version 5 id. The pidDomain was `win32:kirstation4`. The three `claude remote-control` server parents had no session file of their own. A background session had kind `bg` and entrypoint `cli`. A terminal session had kind `interactive` and entrypoint `cli`. Both had version 4 ids. So the stop gate (version 5 id, entrypoint `sdk-cli` and Remote Control) works on Windows as on Linux.

## Revision 2026-11-28: session type, origin icons and the claude.ai link

A row without play or stop gave no reason, and a server session that was not running showed no Remote Control icon. The owner approved these changes.

The node sends the type of each session. Each session summary gains three fields, and the node decides each one:

| Field | Value |
|---|---|
| `origin` | `server` for a version 5 id. For a live session with a version 5 id, the live file decides. With `entrypoint: sdk-cli` it is `server`, the same fact that the stop checks. With another live entrypoint, or none, it is `terminal`: a terminal resumed it. A version 5 session that is not live stays `server`. `background` for a live file with `kind: bg`, or for a job in `~/.claude/jobs` with this session id. `terminal` for a first transcript record with `entrypoint: cli`. `script` for `entrypoint: sdk-cli` with a version 4 id. If none applies, the field is absent. |
| `remoteControl` | True for every server session, and for a live session with a connection. False otherwise. |
| `claudeUrl` | If the node knows the claude.ai id: `https://claude.ai/code/session_<id>`. Otherwise absent. |

The node takes the claude.ai id from these sources, in this order. The first id that gives a valid address wins. A bad id in one source does not hide a good id in the next one:

1. The live session file (`bridgeSessionId`).
2. The chains store (`session-chains.json`).
3. The job file (`~/.claude/jobs/<short id>/state.json`, field `bridgeSessionId`).
4. A `bridge-session` row in the head or tail window that the name reader already reads and caches.
 A `cse_` id and a `session_` id with the same suffix name the same session. A server session that the node never saw running and that has no such row gets no link.

The web uses these fields and no longer reads ids. On an older node without `origin`, the web keeps the version 5 id rule.

In the UI:

- An origin icon sits before the title, muted, with a tooltip and an accessible label: `server` for a server session, `stack-2` for a background session, `terminal-2` for a terminal session, `code` for a script. The session view also shows the word, such as `Server session`.
- The computer icon with the status dot shows for every session with `remoteControl`. If the session is not running, the dot is gray.
- `Open in Claude` is an item of the card's overflow menu and a link in the session view. It opens `claudeUrl` in a new tab. Readers see it too.
- A writer's row with neither play nor stop gets an info button in the strip. A tap opens a popover with one sentence. A server session that is not running gets `Its server starts it when you open it in the Claude app.`. A running terminal session with Remote Control gets `It runs in a terminal. Stop it there.`. Any other case gets `This session has no action here.`. The session view shows the same sentence in the place of the buttons.
- The node's own checks for start and stop stay as they are. They never trust the web.

Approaches:

- A, chosen: the node sends `origin`, `remoteControl` and `claudeUrl`. The rules live in one place, and the node can use facts that the id cannot show.
- B: the web keeps reading the id. The owner rejected it as a guess.
- C: the node also sends the allowed actions. This moves more logic to the node than the owner asked for.
