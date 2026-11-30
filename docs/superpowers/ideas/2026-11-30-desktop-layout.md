# Desktop layout tasks

The web UI is designed for a phone. This list holds the changes that make it work well on a desktop screen. The tasks are in the suggested order. Each task names the files that it touches, as of v0.36.0 on 2026-11-30.

- [x] Per-page width. `web/src/lib/shell/Shell.svelte` puts every page in one `max-w-[720px]` column. Let each page choose its maximum width: wide for Sessions, Instances and Nodes, narrow for forms and settings (SSH setup, Appearance, Updates).
- [x] Card grids. Change the one-column lists to responsive grids with Tailwind container queries, so a card follows the width of its parent box and not the window. The lists are in `GlobalSessionList.svelte`, `InstanceList.svelte`, `NodeList.svelte` and `ssh/NodeAccess.svelte`. Keep the card actions on the bottom row, so that cards of different heights line up.
- [x] Sidebar navigation. At desktop width (about 1024px), replace the bottom bar and the menu sheet with a left sidebar that lists every menu item. Keep the account menu in the header. Remove the bottom padding (`pb-[6.5rem]`) at that width. Decide what the band from 481px to desktop width shows, because today the header and the bottom bar both show there.
- [x] Master-detail sessions. On a wide screen, `routes/sessions/+page.svelte` shows the session list on the left and `SessionView` on the right. Both read the same URL parameters (`host`, `instance`, `session`, `view`, `file`), so no new state is necessary.
- [x] Side-by-side file preview. Today an open file replaces the session header (`SessionView.svelte`). On a wide screen, show the file list and the preview next to each other.
- [x] Shared responsive sheet. `MenuSheet`, `RuleSheet`, `ApproveSheet`, `TargetWizard`, `RecoveryFlow` and `InstanceSettingsDialog` copy the same `max-w-md rounded-t-2xl` bottom sheet. Make one component that is a bottom sheet on a phone and a centered dialog or a right-side panel on a desktop. `NewDialog` already changes form at the `sm:` breakpoint and is the pattern to follow.
- [x] Refresh without touch. Pull to refresh works only with touch. Add a refresh button or a keyboard shortcut for a mouse user.
- [x] Tooltips. Give each icon-only button a `title`.
- [x] Keyboard shortcuts. For example, `/` focuses the session filter.
- [ ] Pointer density. Under the `pointer-fine:` variant, make the 44px touch targets smaller, so a mouse user gets a denser list.
- [x] Header height variable. The sticky filter bar in `GlobalSessionList.svelte` uses the header height as the fixed value `61px`. Use a CSS variable, because the sidebar change can change the header height.
- [x] Bug: `web/src/routes/sessions/+page.svelte` uses a `<params>` tag where it needs `<p>`.

The first two tasks and the bug are done on `feat/desktop-layout`, with the design in `docs/superpowers/specs/2026-11-30-desktop-widths-and-grids-design.md`. That branch also moved the instance logs from the card into a dialog.

On 2026-11-30 the next tasks were built on four stacked branches: `feat/desktop-sidebar` (the sidebar and the header and bottom bar variables), `feat/desktop-refresh-keys` (the Refresh button, the tooltips and the `/` key), `feat/desktop-sheet` (the shared sheet) and `feat/desktop-master-detail` (master-detail sessions and the side-by-side preview). Each branch has its plan in `docs/superpowers/plans/`.
