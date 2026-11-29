# Session Type, Origin Icons and the claude.ai Link Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The node sends each session's origin, its Remote Control reach and its claude.ai address. The web shows an origin icon and the Remote Control icon for every reachable session. It adds an `Open in Claude` link. If a row has no play or stop, it gives the reason.

**Architecture:** The node collects four facts while it builds the session list: the first record's `entrypoint` (scan), background jobs (`~/.claude/jobs`), the chains store, and `bridge-session` rows in the name reader's cached windows. `InstanceSessions.list` turns them into `origin`, `remoteControl` and `claudeUrl`. The web reads these fields and falls back to the id rule on older nodes.

**Tech Stack:** Bun and TypeScript (node), Svelte 5 with SvelteKit, Tailwind and vitest (web), `@tabler/icons-svelte`.

**Spec:** `docs/superpowers/specs/2026-11-28-session-stop-design.md`, section "Revision 2026-11-28: session type, origin icons and the claude.ai link".

## Global Constraints

- Work in `/root/git/claude-rc-launcher.bg-v034`, on branch `feat/background-remote-control-v034`. Run `export PATH=$HOME/.bun/bin:$PATH` before any `bun` command.
- Follow `server/CLAUDE.md` (feature folders, file names, imports). The new server code belongs in `server/src/sessions/`.
- Every file that the instance user owns is untrusted input. Read it with the same guards as `server/src/sessions/live.ts`: no link following (`OPEN_READ_NO_FOLLOW`), a byte limit, a limit on the number of entries, and the real folder inside the real home.
- The node's start and stop checks do not change. They never trust the web.
- A claude.ai id is accepted only as `session_` or `cse_` followed by 10 to 64 letters or digits. Both forms with the same suffix name the same session. The address is `https://claude.ai/code/session_<suffix>`.
- Exact strings: the reasons `Its server starts it when you open it in the Claude app.`, `It runs in a terminal. Stop it there.` and `This session has no action here.`, the menu item `Open in Claude`, and the labels `Server session`, `Background session`, `Terminal session` and `Script`.
- Stage files by name. Never commit `.claude/` or `.superpowers/`. End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A job file or a transcript row with a malformed or hostile claude.ai id. Expected: no `claudeUrl`, and nothing else from the file reaches the web. Test: Task 1, `a malformed id gives no address`.
2. A link or a FIFO in `~/.claude/jobs`. Expected: skipped, and the list still answers. Test: Task 1, `readJobs skips a link and a non-file`.
3. A session that is both a terminal session and a background job (resumed with `--bg`). Expected: `origin` is `background`. Test: Task 2, `a background job wins over a terminal entrypoint`.
4. An older node without `origin`. Expected: the web keeps the version 5 rule for play and stop. Test: Task 3, `without origin the id rule decides`.
5. A writer's row with no action. Expected: the info button with the right reason, and no button for a reader. Test: Task 3, `the info button gives the reason`.

---

### Task 1: The facts on the node

**Files:**
- Modify: `server/src/sessions/scan.ts`, `server/src/sessions/SessionChains.ts`, `server/src/sessions/names.ts`
- Create: `server/src/sessions/jobs.ts`, `server/src/sessions/claudeurl.ts`
- Test: `server/test/sessions/sessions.test.ts` (or the scan test file that `grep -rln "scan(" server/test/sessions` finds), `server/test/sessions/SessionChains.test.ts`, `server/test/sessions/names.test.ts`, new `server/test/sessions/jobs.test.ts` and `server/test/sessions/claudeurl.test.ts`

**Interfaces:**
- `Found` (scan.ts) gains `entrypoint?: string`. It comes from the first record with a cwd. Only a string of 1 to 32 characters counts.
- `SessionChains.bridgeOf(id: string): Promise<string | undefined>`: the bridge id that the store holds for this session id. If several hold it, the newest pair wins.
- `jobs.ts`: `export async function readJobs(home: string, fs?: …): Promise<Map<string, { bridgeId?: string }>>`. It reads `<home>/.claude/jobs/*/state.json`, at most 500 folders and 64 KB per file, and keys the map by the file's `sessionId` (a lowercase UUID). A missing or unreadable folder gives an empty map.
- `names.ts`: the cached read also keeps the last `bridgeSessionId` of a `bridge-session` record found in the head or tail window. Export `async function transcriptBridgeId(fs: TranscriptFs, found: Found, cache: NameCache): Promise<string | undefined>`, which uses the same cache entry as `nameInfoOf`, so a transcript is read once.
- `claudeurl.ts`: `export function claudeUrlOf(bridgeId: string | undefined): string | undefined`. It gives `https://claude.ai/code/session_<suffix>` for a valid `session_` or `cse_` id, and `undefined` otherwise.

- [ ] **Step 1: Write the failing tests:**
  - `scan keeps the entrypoint of the first record`, and `scan drops an entrypoint that is not a short string`.
  - `bridgeOf finds the bridge of an observed session`.
  - `readJobs maps a session id to its bridge id`, `readJobs skips a link and a non-file`, `readJobs gives an empty map without the folder`, and `readJobs ignores a state file over 64 KB`.
  - `transcriptBridgeId finds a bridge-session row in the head`, the same `in the tail`, and `transcriptBridgeId reads the transcript once` (a second call uses the cache).
  - `claudeUrlOf turns cse_ into session_`, `claudeUrlOf keeps session_`, and `a malformed id gives no address` (wrong prefix, a slash, too long, empty).
- [ ] **Step 2: Run the tests.** The test files above. Expected: FAIL.
- [ ] **Step 3: Implement** the five pieces. In `names.ts`, check for `"bridge-session"` in a line before you parse it, as the tail loop already does for titles.
- [ ] **Step 4: Run the tests,** then `bun run typecheck` and eslint on the changed files. Expected: PASS, 0 problems.
- [ ] **Step 5: Commit.** `git commit -m "feat(sessions): read entrypoint, jobs and claude.ai ids for the session list"`

### Task 2: `origin`, `remoteControl` and `claudeUrl` in the summary

**Files:**
- Modify: `server/src/sessions/SessionCatalog.ts` (`SessionSummary`), `server/src/sessions/InstanceSessions.ts` (`list`)
- Test: the `InstanceSessions.list` tests (find them with `grep -rln "\.list()" server/test/sessions`)

**Interfaces:**
- Consumes: Task 1.
- `SessionSummary` gains `origin?: "server" | "background" | "terminal" | "script"`, `remoteControl: boolean` and `claudeUrl?: string`.
- `list()` reads the jobs once per call. Per session it decides, in this order:
  - `origin`: a version 5 id gives `server`. Else a live file with `kind: bg` (`LiveInfo.background`) or a job for the id gives `background`. Else `entrypoint` `cli` gives `terminal`. Else `entrypoint` `sdk-cli` gives `script`. Else the field is absent.
  - `remoteControl`: an `origin` of `server` or a true `live.remoteControl` makes it true.
  - `claudeUrl`: `claudeUrlOf` of the first bridge id from the live file (`LiveInfo.bridgeId`), `chains.bridgeOf(id)`, the job, and `transcriptBridgeId`.

- [ ] **Step 1: Write the failing tests:** `a v5 session is a server session with Remote Control`, `a background job wins over a terminal entrypoint`, `a cli session is a terminal session`, `an sdk-cli v4 session is a script`, `a session with no facts has no origin`, `the live bridge id gives the address`, `the chains store gives the address of a stopped server session`, `a job gives the address`, and `no address without a source`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests,** then `bun test server` once (0 failures), `bun run typecheck` and eslint on the changed files.
- [ ] **Step 5: Commit.** `git commit -m "feat(sessions): the session list says the origin, the reach and the claude.ai address"`

### Task 3: The session list

**Files:**
- Modify: `web/src/lib/features/sessions/api.ts`, `web/src/lib/features/sessions/format.ts`, `web/src/lib/features/sessions/SessionCard.svelte`
- Create: `web/src/lib/features/sessions/OriginIcon.svelte`
- Test: `web/src/lib/features/sessions/format.test.ts`, `web/src/lib/features/sessions/GlobalSessionList.test.ts`

**Interfaces:**
- Consumes: Task 2 (the summary fields). The hub passes rows through unchanged..
- `Session` gains `origin?`, `remoteControl?: boolean` and `claudeUrl?: string`.
- `format.ts`:
  - `backgroundOffer` and `stopOffer` use `origin === "server"` in place of the id rule. Without `origin` (an older node), they keep the id rule.
  - `export function noActionReason(session: Session): string | undefined`, for a session where both offers are `undefined`. It uses the exact reasons of the Global Constraints:
    - the first one for a server session that is not running,
    - the second one for a live terminal session with `live.remoteControl`,
    - the third one for any other case.
  - `export function originLabel(origin: Session["origin"]): string | undefined`: the four labels.
- `OriginIcon.svelte`: props `origin` and `size`. It renders the Tabler icon `server`, `stack-2`, `terminal-2` or `code`. The icon has `role="img"`, the label as `aria-label` and `title`, and a muted color. An absent origin renders nothing.
- `SessionCard.svelte`:
  - The origin icon sits before the title, inside the `title` snippet.
  - The computer icon with the status dot shows for a true `session.remoteControl`. On an older node, `live.remoteControl` decides. If the session is not live, the dot is gray.
  - With `claudeUrl`, the card's `overflow` has one item, `Open in Claude`, with the `external-link` icon. Its `onselect` opens the address in a new tab with `noopener,noreferrer`.
  - For a writer, a row with a reason gets an info button in `actionsEnd` (`info-circle`, ghost icon button, aria-label `Why no action`). A tap opens a `Popover` (`web/src/lib/components/ui/popover`) with the reason. A reader gets no info button.

- [ ] **Step 1: Write the failing tests:**
  - In `format.test.ts`: `without origin the id rule decides`, `origin server decides the offers`, the three `noActionReason` cases, and `originLabel` for the four origins.
  - In `GlobalSessionList.test.ts`: `the origin icon has its label`, `a stopped server session shows the Remote Control icon with a gray dot`, `Open in Claude is in the overflow menu` (the item opens the address in a new tab), `no overflow menu without an address`, `the info button gives the reason` (a tap shows the sentence), and `a reader sees no info button`.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/features/sessions`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests,** then `bun run --cwd web check` and eslint on the changed files.
- [ ] **Step 5: Commit.** `git commit -m "feat(sessions): origin icons, the claude.ai link and the reason on the session list"`

### Task 4: The session view, the docs and a browser check

**Files:**
- Modify: `web/src/lib/features/sessions/SessionView.svelte`, `docs/web-ui.md`, `docs/api.md`
- Test: `web/src/lib/features/sessions/SessionView.test.ts`

**Interfaces:**
- Consumes: Task 3 (`OriginIcon`, `originLabel`, `noActionReason`).
- The session view shows the origin icon and its word (`Server session`) next to the title. With `claudeUrl`, it shows an `Open in Claude` link (a real `<a target="_blank" rel="noopener noreferrer">`) next to the play and stop buttons. For a writer with no action, it shows the reason in place of the buttons.

- [ ] **Step 1: Write the failing tests:** `the view names the origin`, `the view links to claude.ai`, and `the view says why there is no action`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the view. Then update `docs/web-ui.md` with the origin icons, the Remote Control icon on stopped server sessions, `Open in Claude` and the info button. Update `docs/api.md` with the three new fields of the session list. Check each docs file with the plain-English hook.
- [ ] **Step 4: Run** `bun test server ./cli`, `bun run --cwd web test`, `bun run typecheck`, `bun run --cwd web check` and eslint on the changed files. Expected: all pass.
- [ ] **Step 5: Browser check.** In the `.superpowers` workspace, not in the repo, rebuild the Playwright check of the session list. Build the web app, serve it with a few lines of Bun, and answer `/api/...` with fixtures through `page.route`. Playwright and Chromium are pre-installed. If Node cannot resolve `playwright`, find it with `npm root -g` and set `NODE_PATH`. Use one session of each origin, a stopped server session with `claudeUrl`, and a writer. Check three things. The overflow item opens a new page at the address. The info button shows the reason. The play, stop and card clicks still work. Take `list-phone.png` (390 px) and `view-server.png` (the session view of the stopped server session).
- [ ] **Step 6: Commit.** `git commit -m "feat(sessions): origin, claude.ai link and reason in the session view"`
