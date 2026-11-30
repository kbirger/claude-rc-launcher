# Desktop sidebar Implementation Plan

> **For agentic workers:** Implement this plan task by task with superpowers:test-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a desktop screen (1024px and wider), a left sidebar replaces the bottom bar and the menu sheet. Two CSS variables replace the fixed header height and the fixed room of the bottom bar.

**Task list:** `docs/superpowers/ideas/2026-11-30-desktop-layout.md`, tasks "Sidebar navigation" and "Header height variable".

**Tech Stack:** SvelteKit 2 (static SPA), Svelte 5 runes, Tailwind CSS 4.3, shadcn-svelte on bits-ui 2, TanStack Svelte Query, vitest with jsdom.

## Design

The owner asked for this feature and left the design to Claude. Each point below is a call by Claude.

- Breakpoint: Tailwind `lg` (1024px window width). Below it, nothing changes: the bottom bar and the menu sheet stay.
- From `lg`, a new `SideNav` shows on the left. It is `w-48` (12rem) wide. It sticks under the header and is as high as the rest of the window. It lists the same pages as the menu sheet, in the same order: Sessions, Instances, Nodes, Updates, Appearance, and SSH access for an admin, with the same badge of pending requests. A GitHub link sits at the bottom of the sidebar. Log out stays in the account menu of the header, so the sidebar has no Log out.
- The active page has the `secondary` button variant and `aria-current="page"`, as in the menu sheet. Updates is also active on `/history`.
- From `lg`, the bottom bar is hidden (`lg:hidden`), so the menu sheet cannot open there.
- Width: 12rem keeps four card columns at a 1680px window. The page column is then `1680 - 192 - 32 = 1456px` (91rem), which is over the 90rem threshold of `CardGrid`. Do not change the grid thresholds.
- `--header-h` is the height of the sticky header: `0px` up to 480px (the header is hidden there) and `61px` from 481px. The header itself gets `h-(--header-h)`, so the value and the header cannot drift apart.
- `--nav-room` is the room that the page keeps free at its end for the bottom bar: `calc(6.5rem + env(safe-area-inset-bottom))` below 1024px and `1rem` from 1024px.
- The page menu items, their order, the admin rule and the active rule move into one module that both the menu sheet and the sidebar use.

## Global Constraints

- The phone layout (below 481px) and the layout from 481px to 1023px must not change.
- Every existing test passes. The assertions of `MenuSheet.test.ts` and `BottomNav.test.ts` do not change. New assertions may be added.
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons. A hook checks docs that you write and blocks until you fix its hits.
- Commits: conventional, scope `web` or `docs`. End each commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before each commit, from `web/`: `bun run check` (0 errors, 0 warnings), `bun run test` and `bun run lint` pass.

## Review Focus

- A page that scrolls under the sticky header at 481px to 1023px: the Sessions filter bar still sticks right under the header, with no gap and no overlap.
- The file preview (Sessions, open a file) at 1024px and wider: the preview box reaches the bottom of the window and its last line can scroll into view. Below 1024px it behaves as today.
- The SSH badge: one set of queries, not one set for each nav, so the grants poll does not run twice.
- An admin with pending SSH requests sees the badge in the sidebar.
- A window resized across 1024px: the bottom bar and the sidebar swap with no page reload.

---

### Task 1: Shared nav items and CSS variables

**Files:**
- Create: `web/src/lib/shell/nav.ts`, `web/src/lib/shell/nav.test.ts`
- Modify: `web/src/lib/shell/MenuSheet.svelte` (use `nav.ts`)
- Modify: `web/src/routes/layout.css` (the two variables in `:root`, with media queries)
- Modify: `web/src/lib/shell/width.ts`, `web/src/lib/shell/width.test.ts` (`pb-(--nav-room)`)
- Modify: `web/src/lib/shell/Shell.svelte` (the header gets `h-(--header-h)`)
- Modify: `web/src/lib/features/sessions/GlobalSessionList.svelte` (the sticky bar uses `--header-h`)
- Modify: `web/src/lib/features/sessions/FilePreview.svelte` (both `6.5rem` values become `--nav-room`)

**Interfaces:**
- Produces in `nav.ts`: `type NavItem = { href: string; label: string; icon: Component; also?: string }`, `navItems(isAdmin: boolean): NavItem[]`, `isActive(item: NavItem, pathname: string): boolean`, `SSH_HREF` (the SSH item's href, so callers can find it for the badge). The icons are the ones that `MenuSheet.svelte` imports today.

- [ ] Step 1: Write `nav.test.ts`. `navItems(false)` gives the labels `["Sessions", "Instances", "Nodes", "Updates", "Appearance"]`. `navItems(true)` gives the same plus `"SSH access"` at the end. `isActive` of the Updates item is true for `/updates` and `/history`, and false for `/nodes`. Update `width.test.ts`: both `columnClass("wide")` and `columnClass(undefined)` contain `pb-(--nav-room)` and do not contain `6.5rem`.
- [ ] Step 2: Run `bun run test -- nav width` from `web/`. Expected: the new tests fail.
- [ ] Step 3: Implement `nav.ts`. Make `MenuSheet.svelte` use `navItems` and `isActive`. Keep its SSH queries and its markup. Change `width.ts`. Add the variables to `:root` in `layout.css`: `--header-h: 0px` and `--nav-room: calc(6.5rem + env(safe-area-inset-bottom))`, then `@media (min-width: 481px) { :root { --header-h: 61px } }` and `@media (min-width: 1024px) { :root { --nav-room: 1rem } }`. Give the header in `Shell.svelte` the class `h-(--header-h)`. In `GlobalSessionList.svelte`, replace `top-[env(safe-area-inset-top)] min-[481px]:top-[61px]` with `top-[max(env(safe-area-inset-top),var(--header-h))]` and update its comment. In `FilePreview.svelte`, use `var(--nav-room)` for `-mb-...` and `--pane-end`, and update its comment.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint` from `web/`. Expected: all pass, including `MenuSheet.test.ts` with no edits.
- [ ] Step 5: Commit: `feat(web): shared nav items and CSS variables for the header and the bottom bar`.

### Task 2: The sidebar

**Files:**
- Create: `web/src/lib/shell/SideNav.svelte`, `web/src/lib/shell/SideNavHarness.svelte`, `web/src/lib/shell/SideNav.test.ts`
- Create: `web/src/lib/shell/pending.svelte.ts` (the SSH badge count, moved out of `MenuSheet.svelte`)
- Modify: `web/src/lib/shell/MenuSheet.svelte`, `web/src/lib/shell/BottomNav.svelte`, `web/src/lib/shell/BottomNav.test.ts` (one new assertion), `web/src/lib/shell/Shell.svelte`
- Modify: `docs/web-ui.md` (the Layout section)

**Interfaces:**
- Consumes: `navItems`, `isActive` and `SSH_HREF` from Task 1.
- Produces: `pendingGrants(isAdmin: () => boolean): { readonly count: number }` in `pending.svelte.ts`. It holds the two queries that are in `MenuSheet.svelte` today, with the same options and constants. Call it during component init. `SideNav.svelte` has no props. It reads the shell with `getShell()`.

- [ ] Step 1: Write `SideNav.test.ts`, modeled on `MenuSheet.test.ts` (the same fetch stub for `/api/ssh/status` and `/api/ssh/grants`, and `$app/state` mocked to `/sessions`). The harness is like `MenuSheetHarness.svelte` but mounts `SideNav`. Tests:
  - "the sidebar lists the pages in menu order": for role `write`, the link texts of `nav[aria-label="Pages"] a` are `Sessions, Instances, Nodes, Updates, Appearance, GitHub`.
  - "an admin also gets SSH access, with the count of pending requests": with two grants in state `pending`, the SSH access link has a `[data-pending-grants]` badge with the text `2`.
  - "the current page is marked": the Sessions link has `aria-current="page"`, and the others have none.
  - "the GitHub link opens in a new tab": `target="_blank"` and `rel` contains `noopener`.
  - "the sidebar shows only on a wide screen": the `nav` has the classes `hidden` and `lg:flex`.
  Add to `BottomNav.test.ts` one test: the `nav[aria-label="Main"]` has the class `lg:hidden`.
- [ ] Step 2: Run `bun run test -- SideNav BottomNav`. Expected: the new tests fail.
- [ ] Step 3: Implement.
  - `pending.svelte.ts`: move the two SSH queries and `pending` out of `MenuSheet.svelte` into `pendingGrants`. The menu sheet uses it.
  - `SideNav.svelte`: `<nav aria-label="Pages" class="sticky top-(--header-h) hidden h-[calc(100dvh-var(--header-h))] w-48 flex-none flex-col gap-1 overflow-y-auto border-r bg-card p-3 lg:flex">`. Use the same `Button` items as the menu sheet, with `size="touch"` and `class="justify-start"`. Put the GitHub `Button` last with `mt-auto`.
  - `BottomNav.svelte`: add `lg:hidden` to the outer `nav`.
  - `Shell.svelte`: put `SideNav` and the page column side by side from `lg`: `<div class="lg:flex"><SideNav /><div class="min-w-0 flex-1"> (the column div) </div></div>`. The header stays full width above them.
  - One shell, two navs: if the menu sheet and the sidebar both call `pendingGrants`, TanStack shares one query for each key, so the poll runs once. Keep the same query keys.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Expected: all pass.
- [ ] Step 5: In `docs/web-ui.md`, in the Layout section, add a paragraph after the one about the bottom bar: from 1024px, a sidebar on the left lists the pages, the bottom bar is hidden, and Log out is in the account menu of the header. Commit: `feat(web): a sidebar replaces the bottom bar on a desktop screen`.
