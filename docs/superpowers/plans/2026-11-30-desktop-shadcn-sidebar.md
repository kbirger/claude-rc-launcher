# shadcn Sidebar without a top bar Implementation Plan

> **For agentic workers:** Implement this plan task by task with superpowers:test-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From 1024px wide, the shadcn-svelte Sidebar replaces our own `SideNav` and the top bar. It holds the logo, the pages, Refresh, GitHub and the user menu with Log out, and it collapses to an icon rail.

**Tech Stack:** SvelteKit 2 (static SPA), Svelte 5 runes, Tailwind CSS 4.3, shadcn-svelte (Sidebar, Tooltip, DropdownMenu) on bits-ui 2, vitest with jsdom.

## Design

The owner approved this design.

- From 1024px (Tailwind `lg`) there is no top bar. The shadcn-svelte Sidebar is on the left, as high as the window, `collapsible="icon"`.
  - Header: the logo, a link to `/sessions` (as in the header today), and the collapse toggle (`Sidebar.Trigger`) next to it. When the sidebar is collapsed, the logo hides and the toggle stays.
  - Content: the pages from `navItems()` in `web/src/lib/shell/nav.ts`, in the same order. The current page has `isActive` (`aria-current="page"`). SSH access shows the pending count from `pendingGrants()` in `web/src/lib/shell/pending.svelte.ts` with `Sidebar.MenuBadge`.
  - Footer, top to bottom: Refresh (calls `refreshWithMinimum` from `web/src/lib/shell/refresh.ts`, disabled and its icon spins while it runs), GitHub (`REPO_URL`, new tab), and the user: avatar, name and role. A click on the user opens a `DropdownMenu` with the name and role and a Log out item that goes to `shell.logoutUrl`.
  - Collapsed (3rem icon rail): each item shows only its icon, with its label as a tooltip. `Sidebar.Rail` and Cmd/Ctrl+B also toggle it.
  - The state (open or collapsed) is kept in `localStorage` under the key `claude-rc-sidebar`, not in a cookie. Storage can be missing or throw: then the sidebar starts open.
- Width: `SIDEBAR_WIDTH` is `12rem` (not the shadcn 16rem), so four card columns still fit at 1680px. `SIDEBAR_WIDTH_ICON` stays `3rem`.
- The app never uses the mobile sheet of the Sidebar. Below 1024px the bottom bar and the menu sheet stay, and the Sidebar is hidden. In the copied sidebar code, the mobile check must always be false (remove the use of the `is-mobile` hook), and the `md:` classes that show the desktop sidebar become `lg:`.
- The top bar shows from 481px to 1023px only (`max-[481px]:hidden lg:hidden`). The thin top-edge refresh line (`RefreshBar` in the `h-0` div above the header) shows below 481px and from 1024px.
- `--header-h` in `web/src/routes/layout.css` becomes `0px` from 1024px (a third media query). The sticky filter bar, the session list pane and the file preview then sit at the top by themselves.
- Our `SideNav.svelte`, `SideNavHarness.svelte` and `SideNav.test.ts` go away. The new component is `AppSidebar.svelte` in `web/src/lib/shell/`.
- Below 1024px nothing changes.

## Global Constraints

- Add the shadcn components with the CLI: `bun run shadcn-svelte add sidebar --yes` in `web/`. Never pass `--overwrite`. After the add, `git diff --stat -- web/src/lib/components/ui` must show no change to existing files (button, sheet, input, separator and the others have local changes that must stay). If one changed, restore it with `git checkout -- <file>`.
- Get the usage of a shadcn-svelte component from the `shadcn-svelte` MCP (`shadcn-svelte-get` with `type: "component"`), or from `https://shadcn-svelte.com/docs/components/sidebar.md`. The shadcn "nav-user" pattern (a footer DropdownMenu on a `Sidebar.MenuButton` with `size="lg"`) is the model for the user menu.
- Run the Svelte autofixer on every `.svelte` and `.svelte.ts` file that you change or add, and fix every issue. Run it on the copied shadcn files too.
- Every existing test passes. `SideNav.test.ts` goes away with `SideNav.svelte`. Its checks move to `AppSidebar.test.ts`.
- User-facing text and docs follow simple English: short sentences, no contractions, no em-dashes or semicolons. A hook checks Markdown that you write.
- Commits: conventional, scope `web`. End each commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before each commit, from `web/`: `bun run check` (0 errors, 0 warnings), `bun run test` and `bun run lint` pass. Format with Prettier only the files that you change.

## Review Focus

- The sidebar must not show below 1024px, and the menu sheet and bottom bar must work there as before.
- A collapsed sidebar after a reload stays collapsed.
- The user menu works with the keyboard: Enter opens it, Log out is reachable.
- The sticky filter bar and the session list pane stick to the top edge from 1024px, with no gap.
- The phone layout (below 481px) does not change.

---

### Task 1: Add the shadcn Sidebar and adapt it

**Files:**
- Create (CLI): `web/src/lib/components/ui/sidebar/*`, `web/src/lib/components/ui/tooltip/*`, `web/src/lib/components/ui/skeleton/*`, and the `is-mobile` hook if the CLI adds it.
- Modify: `web/src/lib/components/ui/sidebar/constants.ts` (width), `context.svelte.ts` (no mobile), `sidebar-provider.svelte` (no cookie), `sidebar.svelte` and any file with the desktop `md:` breakpoint (to `lg:`).

- [ ] Step 1: Run `bun run shadcn-svelte add sidebar --yes` in `web/`. Check `git diff --stat -- src/lib/components/ui` as the constraints say. Run `bun run check`.
- [ ] Step 2: Adapt the copied code. Set `SIDEBAR_WIDTH = "12rem"`. In `context.svelte.ts`, `isMobile` is always false, and the `IsMobile` import goes away. If nothing imports the `is-mobile` hook anymore, delete it. In `sidebar-provider.svelte`, remove the cookie write: `setOpen` sets `open` and calls `onOpenChange`. Change the `md:` classes that switch the desktop sidebar on to `lg:` (search the sidebar folder for `md:`, and change only the ones about the desktop sidebar and its gap). Add a short comment at each change that says why.
- [ ] Step 3: Run `bun run check`, `bun run test` and `bun run lint`. Run the autofixer on the changed sidebar files. Commit: `feat(web): add the shadcn-svelte Sidebar, adapted for a desktop-only sidebar`.

### Task 2: AppSidebar and the shell without a top bar on a desktop

**Files:**
- Create: `web/src/lib/shell/AppSidebar.svelte`, `web/src/lib/shell/AppSidebarHarness.svelte`, `web/src/lib/shell/AppSidebar.test.ts`, `web/src/lib/shell/sidebarstate.ts`, `web/src/lib/shell/sidebarstate.test.ts`
- Delete: `web/src/lib/shell/SideNav.svelte`, `web/src/lib/shell/SideNavHarness.svelte`, `web/src/lib/shell/SideNav.test.ts`
- Modify: `web/src/lib/shell/Shell.svelte`, `web/src/routes/layout.css`, `docs/web-ui.md` (the Layout section)

**Interfaces:**
- Produces in `sidebarstate.ts`: `readSidebarOpen(): boolean` (true when the stored value is missing or storage throws) and `writeSidebarOpen(open: boolean): void` (ignores a storage error). Key `claude-rc-sidebar`.
- `AppSidebar.svelte` has no props. It reads the shell with `getShell()`, like the old `SideNav` and `MenuSheet`. It must be inside a `Sidebar.Provider`.

- [ ] Step 1: Write the tests.
  - `sidebarstate.test.ts`: true with nothing stored, false after `writeSidebarOpen(false)`, true when `localStorage.getItem` throws (stub it).
  - `AppSidebar.test.ts`. The harness is like the old `SideNavHarness` (shell context with a role, `QueryClientProvider`) and wraps the component in `Sidebar.Provider`. Mock `$app/state` to `/sessions` and stub `fetch` for `/api/ssh/status` and `/api/ssh/grants`, as `SideNav.test.ts` does. Tests:
    - The page links, in order, are Sessions, Instances, Nodes, Updates, Appearance for role `write`. Role `admin` adds SSH access, with a badge `2` for two pending grants.
    - The Sessions link has `aria-current="page"`, and the others have none.
    - The logo link goes to `/sessions`.
    - GitHub opens in a new tab (`target="_blank"`, `rel` contains `noopener`).
    - The user button shows the name from the shell. After it opens (dispatch `pointerdown` as the existing dropdown tests do), the menu has a Log out item, and choosing it goes to `logoutUrl` (check `location.href` the same way `Shell.svelte` sets it, or render Log out as a link with `href={shell.logoutUrl}` and check the href).
    - Refresh calls `invalidateQueries` once, and a second click while it runs does nothing (as in `RefreshButton.test.ts`).
    - The toggle collapses the sidebar: after a click on `[data-slot="sidebar-trigger"]`, `[data-slot="sidebar"]` has `data-state="collapsed"`.
- [ ] Step 2: Run the new tests. Expected: they fail.
- [ ] Step 3: Implement.
  - `AppSidebar.svelte` as in the Design.
  - `Shell.svelte`: wrap the page in `<Sidebar.Provider bind:open={() => sidebarOpen, (value) => { sidebarOpen = value; writeSidebarOpen(value); }}>`, with `sidebarOpen` from `readSidebarOpen()`. Put `<AppSidebar />` and `<Sidebar.Inset>` inside. The inset holds the top bar, the column with the banners and the page, as today. Remove `SideNav` and the `lg:flex` wrapper. The top bar gets `lg:hidden`. The `RefreshButton` and the account menu in the top bar stay for 481px to 1023px. The top-edge `RefreshBar` div shows below 481px and from 1024px. `BottomNav`, `PullToRefresh` and the New dialog stay outside the inset, as today.
  - `layout.css`: `--header-h: 0px` from 1024px.
  - `docs/web-ui.md`, Layout section: replace the sidebar paragraph. From 1024 px there is no top bar. The sidebar on the left has the logo, the pages, Refresh, GitHub and your name with Log out. The arrow button next to the logo, or Cmd+B or Ctrl+B, collapses it to icons, and the app remembers the choice.
- [ ] Step 4: Run `bun run test`, `bun run check` and `bun run lint`. Run the autofixer on every changed or new `.svelte` file. Commit: `feat(web): the shadcn Sidebar replaces the top bar on a desktop screen`.
