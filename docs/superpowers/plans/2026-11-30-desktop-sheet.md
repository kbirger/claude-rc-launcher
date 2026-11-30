# Shared responsive sheet Implementation Plan

> **For agentic workers:** Implement this plan task by task with superpowers:test-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Six panels that slide up from the bottom of the screen open as a panel on the right side on a wider screen. One shared component holds the content part of all six.

**Task list:** `docs/superpowers/ideas/2026-11-30-desktop-layout.md`, task "Shared responsive sheet".

**Tech Stack:** SvelteKit 2 (static SPA), Svelte 5 runes (`MediaQuery` from `svelte/reactivity`), Tailwind CSS 4.3, shadcn-svelte `Sheet` on bits-ui 2, vitest with jsdom.

## Design

The owner left the design to Claude. Each point below is a call by Claude.

- The six panels: `InstanceSettingsDialog`, `RuleSheet`, `ApproveSheet`, `TargetWizard`, `RecoveryFlow` and `ProvisionerKey`. Today each one has the same `<Sheet.Content side="bottom" class="mx-auto max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border-x pb-[calc(1rem+env(safe-area-inset-bottom))]">`.
- `MenuSheet` does not change. It belongs to the bottom bar, and from 1024px the sidebar replaces both.
- Below 640px, a panel is the bottom sheet of today, with the same classes. From 640px (Tailwind `sm`, the same width where the New dialog changes), it is a panel on the right side: as high as the window, `max-w-md` (28rem) wide, with a border on its left side, scrolling inside itself. The page stays visible on its left.
- The side comes from a media query in JavaScript, because the sheet's animation and position depend on its `side` prop. The jsdom tests have no `matchMedia`. Without `matchMedia`, the query reads as false, so the panel is a bottom sheet. This keeps every existing test as it is.
- Each caller keeps its own `Sheet.Root`, its `open` binding and its close guards (for example, the busy guard of the instance settings). Only `Sheet.Content` is shared.
- A resize across 640px while a panel is open moves the panel to the other side. That is acceptable.

## Global Constraints

- Below 640px nothing changes.
- Every existing test passes, and existing assertions do not change.
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons. A hook checks docs that you write and blocks until you fix its hits.
- Commits: conventional, scope `web`. End each commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before each commit, from `web/`: `bun run check` (0 errors, 0 warnings), `bun run test` and `bun run lint` pass.

## Review Focus

- The busy guard of the instance settings: while a change runs, Escape and a click outside still do not close the panel, on both sides.
- A long panel (the target wizard, the recovery flow) scrolls inside the right panel and its last button can be reached.
- The close button (the X of the shadcn sheet) stays at the top right on both sides.
- The panel on the right does not cover the sidebar in a way that blocks the focus trap. The overlay covers the page, as for the bottom sheet.

---

### Task 1: The media query and the shared content

**Files:**
- Create: `web/src/lib/shared/media.svelte.ts`, `web/src/lib/shared/media.test.ts`
- Create: `web/src/lib/components/ResponsiveSheetContent.svelte`, `web/src/lib/components/ResponsiveSheetHarness.svelte`, `web/src/lib/components/ResponsiveSheetContent.test.ts`

**Interfaces:**
- Produces: `mediaQuery(query: string): { readonly current: boolean }` in `media.svelte.ts`. If `globalThis.matchMedia` is a function, it returns `new MediaQuery(query)` from `svelte/reactivity`. Otherwise it returns an object whose `current` is always `false`. Pass the query without parentheses, as `MediaQuery` wants it: `"min-width: 640px"`.
- Produces: `ResponsiveSheetContent.svelte`, a drop-in for `Sheet.Content`. Props: `children: Snippet`, `class?: string`, and every other prop of `Sheet.Content` except `side` (spread onto it). It calls `mediaQuery("min-width: 640px")` once and passes `side="right"` when it matches, else `side="bottom"`.
  - Bottom classes: `mx-auto max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border-x pb-[calc(1rem+env(safe-area-inset-bottom))]`.
  - Right classes: `w-full max-w-md overflow-y-auto pb-4 data-[side=right]:w-full data-[side=right]:sm:max-w-md`. The last two override the `w-3/4` and `sm:max-w-sm` of the shadcn sheet. `cn` (tailwind-merge) keeps the later one.
  - The caller's `class` comes last.

- [ ] Step 1: Write the tests.
  - `media.test.ts`: "without matchMedia the query is false": delete or stub out `globalThis.matchMedia` so that it is `undefined`, and expect `mediaQuery("min-width: 640px").current` to be `false`. Run this inside a Svelte effect root if `MediaQuery` needs one (see `web/test/effect-root.svelte.ts`, helper `inRoot`).
  - `ResponsiveSheetContent.test.ts` (jsdom). The harness mounts `<Sheet.Root open={true}><ResponsiveSheetContent><Sheet.Title>Panel</Sheet.Title><p>Body</p></ResponsiveSheetContent></Sheet.Root>`. Tests: "a narrow screen gets the bottom sheet": with no `matchMedia`, `[data-slot="sheet-content"]` has `data-side="bottom"` and the class `rounded-t-2xl`. "a wide screen gets a panel on the right": stub `window.matchMedia` with a function that returns `{ matches: true, media: query, addEventListener() {}, removeEventListener() {} }` before the mount. Then `data-side` is `"right"`, the class list has `max-w-md` and has no `rounded-t-2xl`. "the content and the close button render on both sides": the text `Body` and a `[data-slot="sheet-close"]` button are present. Remove the stub after each test.
- [ ] Step 2: Run `bun run test -- media ResponsiveSheet` from `web/`. Expected: the new tests fail.
- [ ] Step 3: Implement both files.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: Commit: `feat(web): a sheet content that opens on the right on a wider screen`.

### Task 2: The six panels use it

**Files:**
- Modify: `web/src/lib/features/instances/InstanceSettingsDialog.svelte`, `web/src/lib/features/permissions/RuleSheet.svelte`, `web/src/lib/features/ssh/ApproveSheet.svelte`, `web/src/lib/features/ssh/TargetWizard.svelte`, `web/src/lib/features/ssh/RecoveryFlow.svelte`, `web/src/lib/features/ssh/ProvisionerKey.svelte`
- Test: `web/src/lib/components/ResponsiveSheetContent.test.ts` (one more test)
- Modify: `docs/web-ui.md` (the Layout section)

- [ ] Step 1: Add the test "no panel keeps its own bottom sheet classes": read the source of the six files with `node:fs` (`import.meta.dirname` or a path from `process.cwd()`), and expect none of them to contain the text `rounded-t-2xl`, and each of them to contain `ResponsiveSheetContent`.
- [ ] Step 2: Run it. Expected: it fails.
- [ ] Step 3: In each of the six files, replace `<Sheet.Content side="bottom" class="...">` and its closing tag with `<ResponsiveSheetContent>` and `</ResponsiveSheetContent>`. Keep every other prop that the caller passes to `Sheet.Content`. Keep `Sheet.Root`, `Sheet.Header`, `Sheet.Title` and the rest as they are. Remove the `Sheet` import only if nothing else in the file uses it.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass, with no edits to the existing tests of the six panels.
- [ ] Step 5: In `docs/web-ui.md`, Layout section, add one paragraph: on a screen 640 px wide or more, the settings of an instance, the rule sheet and the SSH panels open as a panel on the right side, and the page stays visible next to it. Commit: `feat(web): the panels open on the right on a wider screen`.
