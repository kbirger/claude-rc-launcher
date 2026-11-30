# Desktop widths and card grids Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a desktop screen, the Sessions list, the Instances page and the Nodes page show their cards in columns. The instance logs open in a dialog.

**Architecture:** A page asks for the wide column through SvelteKit page data: its `+page.ts` returns `{ width: "wide" }`. `Shell.svelte` picks the column class from `page.data.width`. One new `CardGrid` component wraps each card list in a container and sets the columns with Tailwind container queries. The Logs button of an instance card opens a new `InstanceLogsDialog` (shadcn Dialog, same pattern as `NewDialog`) instead of an accordion under the card.

**Tech Stack:** SvelteKit 2 (static SPA, `ssr = false`), Svelte 5 runes, Tailwind CSS 4.3, shadcn-svelte on bits-ui 2, TanStack Svelte Query, vitest with jsdom.

**Spec:** `docs/superpowers/specs/2026-11-30-desktop-widths-and-grids-design.md`

## Global Constraints

- Wide column: maximum width 96rem (1536px). Narrow column: maximum width 720px, as today.
- Wide pages: `/instances`, `/nodes`, and `/sessions` without a `session` parameter. Every other page and `/sessions?session=...` stay narrow.
- Grid columns follow the width of the list (container queries), not the window: 1 column below 40rem, 2 from 40rem, 3 from 64rem, 4 from 90rem. Gap stays `gap-3`.
- All cards in a grid row have the same height. The action strip of an `EntityCard` sits at the bottom edge of the card.
- The phone layout (below 640px) must not change, except that the logs open in a dialog.
- Logs dialog: full screen on a phone, centered from the `sm` breakpoint with `sm:max-w-3xl` (48rem) and `sm:max-h-[80vh]`, the same classes as `NewDialog` otherwise. It reads the logs once each time it opens (the current `instanceLogsQuery` behavior).
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons.
- Commits: conventional, scope `web` (for example `feat(web): ...`). Each commit message ends with the attribution line the session gives.
- Before each commit, with `export PATH=$HOME/.bun/bin:$PATH` from the repo root: `bun run --cwd web check` (0 errors, 0 warnings) and `bun run --cwd web test` pass. The last task also runs `bun run typecheck`, `bun run test` and `bun run build`.

## Review Focus

- The instance list refreshes every 5 seconds. While the logs dialog is open, a refresh must not close it or read the logs again. (Test in Task 3.)
- An instance that is stopped from another device while its logs dialog is open: the dialog stays open and still shows its text, and nothing throws. (Test in Task 3.)
- A click from the session list to a session, and Back: the column changes from wide to narrow and back, because the load reads `url.searchParams`. (Test in Task 1, browser check in Task 4.)
- A long instance path or session title in a narrow grid cell (four columns): the text wraps or truncates inside the card and never makes the page scroll sideways. (Browser check in Task 4.)
- A card with no action strip (a reader, or a starting row) next to a card with a strip: the row still lines up, and the empty card fills the cell height. (Browser check in Task 4.)

---

### Task 1: Page width from page data

**Files:**
- Create: `web/src/lib/shell/width.ts`, `web/src/lib/shell/width.test.ts`
- Create: `web/src/routes/instances/+page.ts`, `web/src/routes/nodes/+page.ts`, `web/src/routes/sessions/+page.ts`, `web/src/routes/sessions/load.test.ts`
- Modify: `web/src/app.d.ts`, `web/src/lib/shell/Shell.svelte` (the column `div` after `</header>`)
- Modify: `web/src/routes/sessions/+page.svelte:34` (the `<params>` tag becomes `<p>`)

**Interfaces:**
- Produces: `type PageWidth = "wide"` and `columnClass(width: PageWidth | undefined): string` in `web/src/lib/shell/width.ts`. `App.PageData` gets `width?: PageWidth`.

- [ ] **Step 0: Move to a new branch and commit the docs**

The task list, the spec and this plan are untracked files on `feat/ssh-windows-node`. Untracked files move with a branch switch.

```bash
git switch -c feat/desktop-layout main
git add docs/superpowers/ideas/2026-11-30-desktop-layout.md docs/superpowers/specs/2026-11-30-desktop-widths-and-grids-design.md docs/superpowers/plans/2026-11-30-desktop-widths-and-grids.md
git commit -m "docs: desktop layout tasks, design and plan for widths and grids"
```

- [ ] **Step 1: Write the failing tests**

`width.test.ts`:
- `columnClass("wide")` contains `max-w-[96rem]` and does not contain `max-w-[720px]`.
- `columnClass(undefined)` contains `max-w-[720px]`.

`load.test.ts` (import `load` from `./+page`, call it with `{ url: new URL(...) }` cast to the load event type):
- `http://x/sessions` gives `{ width: "wide" }`.
- `http://x/sessions?host=local&instance=a` gives `{ width: "wide" }` (the filtered list is still a list).
- `http://x/sessions?host=local&instance=a&session=s1` gives `{}`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun run --cwd web test -- width load`
Expected: FAIL, the modules do not exist.

- [ ] **Step 3: Implement**

- `width.ts`: `columnClass` returns the full class string of the column `div`. It is the current string with `max-w-[720px]` replaced by `max-w-[96rem]` for `"wide"`. Keep the whole string in the file, so that Tailwind finds both classes.
- `app.d.ts`: `interface PageData { width?: import("$lib/shell/width").PageWidth }` in `namespace App`. If the `$lib` alias does not resolve there, use the `#lib` alias that the app uses.
- `instances/+page.ts` and `nodes/+page.ts`: `export const load: PageLoad = () => ({ width: "wide" as const })`.
- `sessions/+page.ts`: if `url.searchParams.has("session")`, `load` returns `{}`. Otherwise it returns `{ width: "wide" as const }`.
- `Shell.svelte`: the column `div` uses `class={columnClass(page.data.width)}`.
- `sessions/+page.svelte:34`: `<params ...>` becomes `<p ...>`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run --cwd web test -- width load` and `bun run --cwd web check`
Expected: PASS, and check reports 0 errors and 0 warnings.

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/shell/width.ts web/src/lib/shell/width.test.ts web/src/app.d.ts web/src/lib/shell/Shell.svelte web/src/routes/instances/+page.ts web/src/routes/nodes/+page.ts web/src/routes/sessions/+page.ts web/src/routes/sessions/load.test.ts web/src/routes/sessions/+page.svelte
git commit -m "feat(web): a wide column for the list pages"
```

### Task 2: Card grids

**Files:**
- Create: `web/src/lib/components/CardGrid.svelte`, `web/src/lib/components/CardGridHarness.svelte`, `web/src/lib/components/CardGrid.test.ts`
- Modify: `web/src/lib/components/EntityCard.svelte` (root and content classes, the strip)
- Modify: `web/src/lib/features/sessions/SessionCard.svelte` (the link and `Card.Root` fill the cell)
- Modify: `web/src/lib/features/sessions/GlobalSessionList.svelte:107`, `web/src/lib/features/instances/InstanceList.svelte:130`, `web/src/lib/features/hosts/NodeList.svelte:83`
- Modify: `web/src/routes/instances/+page.svelte` (the `+ New` button)
- Test: `web/src/lib/components/EntityCard.test.ts`, `web/src/lib/features/hosts/NodeList.test.ts`

**Interfaces:**
- Produces: `CardGrid.svelte` with props `{ children: Snippet } & HTMLAttributes<HTMLUListElement>`. It renders `<div class="@container/cards min-w-0"><ul {...rest} class={cn(GRID, className)}>{@render children()}</ul></div>`. `GRID` is `grid grid-cols-[minmax(0,1fr)] gap-3 @min-[40rem]/cards:grid-cols-2 @min-[64rem]/cards:grid-cols-3 @min-[90rem]/cards:grid-cols-4`. The callers keep their own `<li class="min-w-0">` items.

- [ ] **Step 1: Write the failing tests**

`CardGrid.test.ts` (the test component `CardGridHarness.svelte` renders a `CardGrid` with `aria-label="Things"` and two `<li>` items):
- The `ul[aria-label="Things"]` has two `li` children.
- Its parent element has the class `@container/cards`.
- Its class list contains `@min-[40rem]/cards:grid-cols-2`, `@min-[64rem]/cards:grid-cols-3` and `@min-[90rem]/cards:grid-cols-4`.

`EntityCard.test.ts`, new test "the card fills its grid cell and keeps the strip at the bottom":
- The `[data-slot="entity-card"]` element has the class `h-full`.
- The `[data-slot="entity-card-actions"]` element has the class `mt-auto`.

`NodeList.test.ts`, new test "the node cards sit in a card grid":
- The parent of `ul[aria-label="Nodes"]` has the class `@container/cards`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun run --cwd web test -- CardGrid EntityCard NodeList`
Expected: FAIL on the new tests only.

- [ ] **Step 3: Implement**

- `CardGrid.svelte` as in Interfaces, in the shadcn style (`cn`, `data-slot="card-grid"` on the `ul`).
- `EntityCard.svelte`: `Card.Root` gets `h-full`. `Card.Content` gets `flex-1`. The strip `div` replaces `mt-1` with `mt-auto`, and the element before it keeps a 4px gap (add `pt-1` to the strip). The footer stays after the strip.
- `SessionCard.svelte`: the link gets `h-full` and `Card.Root` gets `h-full`.
- The three lists use `<CardGrid>` in place of their `<ul class="grid ...">`. `NodeList` keeps `aria-label="Nodes"`.
- `instances/+page.svelte`: the `+ New` button keeps `flex-1` on a phone and gets `sm:flex-none` so that it does not stretch over a wide column. This is a call by Claude, not in the spec.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run --cwd web test` and `bun run --cwd web check`
Expected: all PASS, check reports 0 errors and 0 warnings. The existing tests that check the strip and the cards keep passing without edits.

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/components web/src/lib/features/sessions/SessionCard.svelte web/src/lib/features/sessions/GlobalSessionList.svelte web/src/lib/features/instances/InstanceList.svelte web/src/lib/features/hosts web/src/routes/instances/+page.svelte
git commit -m "feat(web): card lists become grids on wide screens"
```

### Task 3: Logs dialog

**Files:**
- Create: `web/src/lib/features/instances/InstanceLogsDialog.svelte`
- Modify: `web/src/lib/features/instances/InstanceLogs.svelte` (the `pre` fills the dialog)
- Modify: `web/src/lib/features/instances/InstanceList.svelte` (remove `open`, `toggleLogs`, the `logs` snippet and the `footer` prop; add the dialog)
- Modify: `docs/web-ui.md:60` and the `instance-logs.png` alt text at line 72
- Test: `web/src/lib/features/instances/InstanceList.test.ts` (replace "Logs opens the log panel" at line 228)

**Interfaces:**
- Consumes: `InstanceLogs` with props `{ host: string; id: string }`, `instanceLogsQuery` unchanged.
- Produces: `InstanceLogsDialog.svelte` with the props `open` (boolean, bindable), `host`, `id` and `name` (strings).

- [ ] **Step 1: Write the failing tests**

Replace "Logs opens the log panel" with these tests in `InstanceList.test.ts`. The dialog renders in a portal, so the tests query `document.body`, not the list. The fake fetch in this file already answers `/logs` with `LOG LINE`. Count the `/logs` calls in it.

- "the Logs button opens a dialog with the logs of the instance": the button has `aria-haspopup="dialog"` and no `aria-expanded`. After a click, `[role="dialog"]` exists. Its title text is `Logs of <name of the instance>`. A `pre` in it has the text `LOG LINE`. No `[data-slot="entity-card"]` contains a `pre`.
- "Close closes the logs dialog, and a second open reads the logs again": click Close, then `[role="dialog"]` is gone. Click Logs again, then the `/logs` call count is 2.
- "a list refresh keeps the logs dialog open and does not read the logs again": open the dialog, then `client.invalidateQueries({ queryKey: ["instances", host] })` and wait for the next list call. The dialog is still there, and the `/logs` call count is still 1.
- "the logs dialog stays open after its instance leaves the list": open the dialog, set `list = []`, invalidate as above and wait. The dialog and its `pre` are still there, and no error is logged.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun run --cwd web test -- InstanceList`
Expected: the four new tests FAIL. All other tests PASS.

- [ ] **Step 3: Implement**

- `InstanceLogsDialog.svelte`: `Dialog.Root bind:open`. `Dialog.Content` with `showCloseButton={false}` and the class `flex h-dvh max-w-full flex-col gap-3 overflow-hidden rounded-none bg-background p-4 sm:h-auto sm:max-h-[80vh] sm:max-w-3xl sm:rounded-xl`. A header row like `NewDialog`: `Dialog.Title` with the text `Logs of {name}` (with `min-w-0 [overflow-wrap:anywhere]`) and an outline `Close` button with `size="touch"`. A `Dialog.Description class="sr-only"` with the text `The last lines of the journal of this instance.` Then `<InstanceLogs {host} {id} />`.
- `InstanceLogs.svelte`: the `pre` replaces `max-h-[40vh]` with `min-h-0 flex-1`. `InstanceLogs` has no other user.
- `InstanceList.svelte`: follow the existing `editing` and `editOpen` pattern of the settings dialog. Keep `let logsFor = $state<Instance | null>(null)` and `let logsOpen = $state(false)`. The Logs button sets both and drops its `ChevronDown` and `aria-expanded`, and gets `aria-haspopup="dialog"`. Render the dialog once after the list, outside the `{#each}`, while `logsFor` is set. Remove `open`, `toggleLogs`, the `logs` snippet and the `footer` prop. If nothing else uses the `ChevronDown` import, remove it too.
- `docs/web-ui.md:60`: the Logs row says `Opens the last lines of the journal of the instance in a dialog.` The alt text at line 72 says `The logs of an instance in a dialog`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run --cwd web test` and `bun run --cwd web check`
Expected: all PASS, check reports 0 errors and 0 warnings.

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/features/instances docs/web-ui.md
git commit -m "feat(web): the instance logs open in a dialog"
```

### Task 4: Browser check and screenshots

Tests do not cover layout, so this task looks at the result in a real browser and updates the two screenshots that changed.

**Files:**
- Modify: `docs/images/screens/instance-logs.png`, `docs/images/screens/desktop.png`
- Scripts for this check go in a scratch folder outside the repo.

- [ ] **Step 1: Start the fake API and the dev server**

Run `bun web/test/fake-api.ts` (port 8080) and `bun run --cwd web dev` in the background. Start five instances through the fake API with `POST /api/hosts/local/instances`, one of them with a path of at least 80 characters. The fake API has no `/api/sessions`. For the Sessions list, answer that call with Playwright `page.route("**/api/sessions", ...)`. Give eight sessions in the `AllSessions` shape of `web/src/lib/features/sessions/api.ts`, one with a title of at least 120 characters.

- [ ] **Step 2: Check at desktop width**

With Playwright Chromium at 1680x1050, deviceScaleFactor 1, check each item and write down the result:
- `/instances`, `/nodes` and `/sessions` use the wide column, and `/appearance` stays at 720px.
- `/instances` shows four columns at 1680px. At 1100px it shows three, and at 800px two.
- The cards in a row have the same height, and the action strips line up at the bottom.
- The long path and the long title stay inside their cards, and `document.documentElement.scrollWidth` equals the window width.
- From `/sessions`, open a session. The column is 720px. Go Back, and the column is wide again.
- Logs opens a centered dialog about 48rem wide, Escape closes it, and the focus goes back to the Logs button.

- [ ] **Step 3: Check at phone width**

At 390x844 (deviceScaleFactor 1): every list is one column, the `+ New` button fills its row, and Logs opens a full-screen dialog with a working Close button. Compare `/instances` with a screenshot of `main` at the same size. The logs behavior is the only difference.

- [ ] **Step 4: Update the screenshots**

Take `desktop.png` at 1680x1050 with deviceScaleFactor 2 (3360x2100, the same as the old file) on `/instances` with the five instances. Take `instance-logs.png` with the logs dialog open, at the size of the old file (1082x2202 pixels: a viewport of 541x1101 with deviceScaleFactor 2).

- [ ] **Step 5: Run the full checks**

Run from the repo root, with bun on PATH: `bun run typecheck`, `bun run --cwd web check`, `bun run test`, `bun run build`.
Expected: all pass. A failure in `mkdir owner > dirOwner is forwarded to makeDir` or in the `install-binary.sh` tests is known in this sandbox. Check such a failure on `main` before you call it sandbox-only.

- [ ] **Step 6: Commit**

```bash
git add docs/images/screens/instance-logs.png docs/images/screens/desktop.png
git commit -m "docs: screenshots of the grid and the logs dialog"
```
