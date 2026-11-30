# Refresh button, tooltips and a filter shortcut Implementation Plan

> **For agentic workers:** Implement this plan task by task with superpowers:test-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A mouse user can refresh the data on screen, every icon-only button has a tooltip, and the `/` key puts the cursor in the session filter.

**Task list:** `docs/superpowers/ideas/2026-11-30-desktop-layout.md`, tasks "Refresh without touch", "Tooltips" and "Keyboard shortcuts".

**Tech Stack:** SvelteKit 2 (static SPA), Svelte 5 runes, Tailwind CSS 4.3, shadcn-svelte on bits-ui 2, TanStack Svelte Query, vitest with jsdom.

## Design

The owner left the design to Claude. Each point below is a call by Claude.

- Refresh: a Refresh icon button in the header, left of the account menu. The header shows from 481px, and a phone below that has pull to refresh. The button does exactly what pull to refresh does: it marks every query except `["me"]` as stale and refetches the active ones. The page does not reload. While a refresh runs, the button is disabled and its icon turns (`animate-spin`, off with `motion-reduce:animate-none`).
- One refresh function: `refreshScreen(client)` holds the call that `PullToRefresh.svelte` makes today. Pull to refresh and the button both use it.
- Tooltips: native `title` only. No shadcn tooltip and no new dependency. Three buttons have no `title` today: the More button of `EntityCard` (title = its `overflowLabel`), the back chevron of the logs dialog (title `Close`) and the Menu button of the bottom bar (title `Menu`).
- Shortcut: `/` focuses the filter of the Sessions list. It does nothing while the focus is in an input, a textarea, a select or an element with `contenteditable`, while a dialog is open (`[role="dialog"]` or `[role="alertdialog"]` in the document), or when Ctrl, Meta or Alt is down. When it acts, it prevents the default (Firefox quick find). The filter input gets `aria-keyshortcuts="/"`. A small `/` key hint shows at the right end of the input from `lg` while the input is empty.
- No other shortcuts. A shortcut for New or for refresh is not in scope.

## Global Constraints

- The phone layout must not change, except that the Menu button gets a `title`.
- Every existing test passes. Existing assertions do not change.
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons. A hook checks docs that you write and blocks until you fix its hits.
- Commits: conventional, scope `web`. End each commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before each commit, from `web/`: `bun run check` (0 errors, 0 warnings), `bun run test` and `bun run lint` pass.

## Review Focus

- A second click on Refresh while a refresh runs does nothing.
- Pull to refresh still works as before: the same queries refetch, and `me` does not.
- `/` typed into the filter itself, into the New dialog or into a rename field adds a `/` to that field and does not jump.
- `/` on a page that is not the Sessions list does nothing, and the listener goes away when the list unmounts.
- The key hint does not cover the text that the user types.

---

### Task 1: One refresh function and a Refresh button

**Files:**
- Create: `web/src/lib/shell/refresh.ts`, `web/src/lib/shell/refresh.test.ts`
- Create: `web/src/lib/shell/RefreshButton.svelte`, `web/src/lib/shell/RefreshButtonHarness.svelte`, `web/src/lib/shell/RefreshButton.test.ts`
- Modify: `web/src/lib/shell/PullToRefresh.svelte` (use `refreshScreen`), `web/src/lib/shell/Shell.svelte` (the button in the header)

**Interfaces:**
- Produces: `refreshScreen(client: QueryClient): Promise<void>` in `refresh.ts`. It calls `client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "me" })`. `RefreshButton.svelte` has no props and takes the client with `useQueryClient()`.

- [ ] Step 1: Write the tests.
  - `refresh.test.ts`, "refreshScreen marks every query but me as invalid": a `QueryClient` with data set for `["me"]`, `["instances", "h"]` and `["sessions"]` (`setQueryData`). After `await refreshScreen(client)`, `isInvalidated` of the state of `["instances","h"]` and `["sessions"]` is true, and of `["me"]` is false.
  - `RefreshButton.test.ts` (the harness gives a `QueryClientProvider`): "the button has the name Refresh and a tooltip" (`aria-label` and `title` are `Refresh`). "a click refreshes once, and a second click during the refresh does nothing": spy on `client.invalidateQueries` with a promise that you resolve by hand. Click twice. Expect one call and `disabled` true. Resolve, flush, and expect `disabled` false.
- [ ] Step 2: Run `bun run test -- refresh RefreshButton` from `web/`. Expected: the new tests fail.
- [ ] Step 3: Implement `refresh.ts` and `RefreshButton.svelte` (`Button` with `variant="ghost"`, `size="icon-touch"`, the `refresh` icon of `ActionIcon` or `@tabler/icons-svelte/icons/refresh`). In `PullToRefresh.svelte`, replace its own `invalidateQueries` call with `refreshScreen(client)` and keep its 400 ms minimum. In `Shell.svelte`, put `<RefreshButton />` in the header. Move the `ml-auto` from the account menu trigger to the button, so the button sits left of the account menu.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: Commit: `feat(web): a Refresh button in the header`.

### Task 2: Tooltips on the last icon-only buttons

**Files:**
- Modify: `web/src/lib/components/EntityCard.svelte` (the More trigger), `web/src/lib/features/instances/InstanceLogsDialog.svelte` (the back chevron), `web/src/lib/shell/BottomNav.svelte` (Menu)
- Test: `web/src/lib/components/EntityCard.test.ts`, `web/src/lib/features/instances/InstanceList.test.ts`, `web/src/lib/shell/BottomNav.test.ts`

- [ ] Step 1: Add one assertion test to each test file: the More button has `title` equal to its `aria-label`, the logs dialog's `button[aria-label="Close"]` has `title="Close"`, and the Menu button has `title="Menu"`.
- [ ] Step 2: Run them. Expected: they fail.
- [ ] Step 3: Add the three `title` attributes.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: Commit: `feat(web): tooltips on the last icon-only buttons`.

### Task 3: The `/` shortcut for the session filter

**Files:**
- Create: `web/src/lib/shell/keys.ts`, `web/src/lib/shell/keys.test.ts`
- Modify: `web/src/lib/features/sessions/GlobalSessionList.svelte`, `web/src/lib/features/sessions/GlobalSessionList.test.ts`
- Modify: `docs/web-ui.md` (the Refresh button in the Layout section, the shortcut in the section about the session list)

**Interfaces:**
- Produces: `isFilterShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "target">, doc: Document): boolean` in `keys.ts`.

- [ ] Step 1: Write the tests.
  - `keys.test.ts` (jsdom): true for `/` with the target `document.body`. False for another key, for each of Ctrl, Meta and Alt, for a target that is an `input`, a `textarea`, a `select` or an element with `contenteditable="true"`, and while the document holds an element with `role="dialog"` or `role="alertdialog"`.
  - `GlobalSessionList.test.ts`: "/ puts the cursor in the filter": dispatch a `keydown` with key `/` on `window`. The filter input is `document.activeElement` and the event is `defaultPrevented`. "/ typed into the filter does not move the focus": with the filter focused, dispatch the event with the input as target. `defaultPrevented` is false. "the filter names its shortcut": the input has `aria-keyshortcuts="/"`.
- [ ] Step 2: Run `bun run test -- keys GlobalSessionList`. Expected: the new tests fail.
- [ ] Step 3: Implement `keys.ts`. In `GlobalSessionList.svelte`, add `<svelte:window onkeydown={...} />`. It calls `isFilterShortcut(event, document)` and, if true, calls `preventDefault()` and focuses the input (`bind:ref` on the shadcn `Input`). Add `aria-keyshortcuts="/"` to the input. Add the hint: `<kbd aria-hidden="true" class="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 rounded border px-1.5 text-xs text-muted-foreground lg:block">/</kbd>`, rendered only while `filter` is empty. Give the input `lg:pr-9` so that typed text never runs under the hint.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: In `docs/web-ui.md`: in the Layout section, after the paragraph about pull to refresh, add that from 481px a Refresh button in the header does the same. In the part about the Sessions list filter, add that the `/` key puts the cursor in the filter. Commit: `feat(web): the / key puts the cursor in the session filter`.
