# Master-detail sessions and side-by-side preview Implementation Plan

> **For agentic workers:** Implement this plan task by task with superpowers:test-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a wide screen, the session list stays on the left while one session shows on the right. While a file is open, its file list stays on the left of the preview.

**Task list:** `docs/superpowers/ideas/2026-11-30-desktop-layout.md`, tasks "Master-detail sessions" and "Side-by-side file preview".

**Tech Stack:** SvelteKit 2 (static SPA), Svelte 5 runes, Tailwind CSS 4.3, shadcn-svelte on bits-ui 2, TanStack Svelte Query, vitest with jsdom.

## Design

The owner left the design to Claude. Each point below is a call by Claude.

- Wide mode starts at a window width of 1280px. The page asks `mediaQuery("min-width: 1280px")` from `web/src/lib/shared/media.svelte.ts`. That function reads as false where `matchMedia` is missing, so the jsdom tests see the narrow mode of today. At 1280px the sidebar takes 12rem, so the content has at least 1056px.
- Below 1280px, nothing changes for the user: the list, or one session in a column of 720px.
- The `/sessions` page always asks for the wide column now. Its load returns `{ width: "wide" }` for every address. In the narrow mode, the page puts a single session in a `mx-auto w-full max-w-[720px]` box itself. This also removes the old difference between `has("session")` and `get("session")`.
- Wide mode, a session open, no file open: two columns, `grid-cols-[24rem_minmax(0,1fr)]` with `gap-6`.
  - Left: the session list in pane mode. It sticks under the header and scrolls inside itself (`sticky`, `self-start`, `overflow-y-auto`, a maximum height of the window less the header and 2rem). It shows the list of all sessions with the node filter, also when the address names an instance. The open session has the `selected` ring of `EntityCard`. A click on another session opens it on the right.
  - Right: `SessionView` with no "Back to sessions" button, because the list is in view.
  - The list must not mount again when the open session changes. Keep it outside the `{#key}` block that wraps `SessionView`.
- Wide mode, a file open: the session list steps aside. `SessionView` uses the whole width and shows two columns: its Files section (the Touched, Changed and Folder tabs with their list) on the left at 24rem, and the preview on the right. The left list is the same markup as the Files section without a file, so the tabs and their address handling stay in one place. The Back button of the preview closes the file as today, and the session list comes back.
- Pane mode of the session list: the sticky filter bar sticks at the top of the pane (`top-0`), not under the header, and has no `-mx-4` and no side padding. The cards are in one column, because the pane is narrower than the 40rem grid threshold.
- The sessions stream: the list and the view both call `connectSessions`. The stream counts its users, so one stream stays open. Do not change this.

## Global Constraints

- Below 1280px nothing changes for the user, and every existing test passes with its assertions unchanged, except `web/src/routes/sessions/load.test.ts`, whose expected values change on purpose.
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons. A hook checks docs that you write and blocks until you fix its hits.
- Commits: conventional, scope `web`. End each commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before each commit, from `web/`: `bun run check` (0 errors, 0 warnings), `bun run test` and `bun run lint` pass.
- Format with Prettier only the files that you change.

## Review Focus

- A click on another session in the left pane: the right side changes, the left pane keeps its scroll position and its filter text.
- Back and Forward in the browser between two sessions and a file: each state shows the right panes.
- The file preview in wide mode: the preview box reaches the bottom of the window, and the left file list scrolls on its own if it is long.
- A resize across 1280px with a session open: the page changes between the two modes with no error.
- One sessions stream, not two, while the list and the view are both on the page.

---

### Task 1: The page width, the pane mode and the selected session

**Files:**
- Modify: `web/src/routes/sessions/+page.ts`, `web/src/routes/sessions/load.test.ts`
- Modify: `web/src/lib/features/sessions/GlobalSessionList.svelte`, `web/src/lib/features/sessions/GlobalSessionList.test.ts`
- Modify: `web/src/lib/features/sessions/SessionCard.svelte` (pass `selected` to `EntityCard`)

**Interfaces:**
- Produces: two new optional props of `GlobalSessionList`: `pane?: boolean` (default false) and `selected?: string` (a `sessionKey`, default empty). One new optional prop of `SessionCard`: `selected?: boolean` (default false).

- [ ] Step 1: Write the tests.
  - `load.test.ts`: every case, also the one with `session=s1`, gives `{ width: "wide" }`. Add a case for `session=` with an empty value.
  - `GlobalSessionList.test.ts`: "in pane mode the filter bar sticks at the top of the pane": with `pane`, the sticky bar has the class `top-0` and has no `-mx-4`. "without pane mode the bar is as before": it has `top-[max(env(safe-area-inset-top),var(--header-h))]` and `-mx-4`. "the selected session has a ring": with `selected` set to the key of one session, that card's `[data-slot="entity-card"]` has the class `ring-2`, and the other cards do not.
- [ ] Step 2: Run `bun run test -- load GlobalSessionList`. Expected: the new tests fail.
- [ ] Step 3: Implement. The load returns `{ width: "wide" as const }` always. Update its comment. In `GlobalSessionList.svelte`, choose the classes of the sticky bar by `pane`, and pass `selected={sessionKey(s) === selected}` to each `SessionCard`. `SessionCard` passes `selected` to `EntityCard`.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: Commit: `feat(web): a pane mode and a selected session for the session list`.

### Task 2: Split mode of the session view

**Files:**
- Modify: `web/src/lib/features/sessions/SessionView.svelte`
- Test: `web/src/lib/features/sessions/SessionView.test.ts` (or the existing test file of `SessionView`, with `SessionViewHarness.svelte`)

**Interfaces:**
- Produces: two new optional props of `SessionView`: `back?: boolean` (default true: show "Back to sessions") and `split?: boolean` (default false). With `split` and an open file (`file` or `abs`), the view shows `grid grid-cols-[24rem_minmax(0,1fr)] gap-6`: the Files section on the left, the preview on the right. Without an open file, `split` changes nothing.

- [ ] Step 1: Write the tests in the existing `SessionView` test file.
  - "back=false hides Back to sessions": no link with the text `Back to sessions`.
  - "split with an open file shows the file tabs next to the preview": with `split`, `view="touched"` and a `file`, the page has the tab list `[aria-label="Session files"]` and the preview (the `FilePreview` root, for example its Back link text `Back to touched files`).
  - "without split an open file hides the file tabs": the same props without `split`. No `[aria-label="Session files"]`.
- [ ] Step 2: Run the tests. Expected: the new tests fail.
- [ ] Step 3: Implement. Move the markup of the Files section (the `<h3>Files</h3>` and the `Tabs.Root` with its content, now in the last `{:else}` branch) into a `{#snippet filesSection()}`. Render it in that branch as today. Add the split branch for an open file: the grid with `{@render filesSection()}` on the left and the existing `FilePreview` on the right. Hide the Back to sessions button when `back` is false.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: Commit: `feat(web): the session view shows the file list next to the preview in split mode`.

### Task 3: The page puts it together

**Files:**
- Modify: `web/src/routes/sessions/+page.svelte`
- Create: `web/src/routes/sessions/SessionsPageHarness.svelte`, `web/src/routes/sessions/page.test.ts` (model: `web/src/routes/instances/page.test.ts` and its harness, which mock `$app/state` and `fetch`)
- Modify: `docs/web-ui.md` (the Sessions section)

- [ ] Step 1: Write `page.test.ts`. Stub `window.matchMedia` as in `web/src/lib/components/ResponsiveSheetContent.test.ts`.
  - "a wide screen shows the list and the open session": with `matches: true` and an address with `host`, `instance` and `session`, the page has the filter input `Filter sessions` and no link `Back to sessions`.
  - "a narrow screen shows only the open session": with no `matchMedia`, the same address gives the link `Back to sessions` and no filter input.
  - "a wide screen with an open file shows no session list": with `matches: true` and a `file` in the address, no filter input.
- [ ] Step 2: Run the tests. Expected: they fail.
- [ ] Step 3: Implement the layout of the Design section in `+page.svelte`. In the narrow mode, wrap the single session in `mx-auto w-full max-w-[720px]`. In wide mode without a file, render the two columns: the pane with `<GlobalSessionList pane selected={...} ...>` (no `host` and no `instance`, so it lists all sessions) and `<SessionView back={false} ...>`. In wide mode with a file, render `<SessionView split ...>` alone. The key of the open session is `${host}|${instance}|${session}`.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: In `docs/web-ui.md`, in the Sessions part, add a paragraph: from 1280 px wide, the session list stays on the left when you open a session, and the session shows on the right. When you open a file, the file list stays on the left of the preview. Commit: `feat(web): the session list stays next to the open session on a wide screen`.
