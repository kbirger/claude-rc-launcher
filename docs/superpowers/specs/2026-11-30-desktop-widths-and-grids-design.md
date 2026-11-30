# Desktop widths and card grids: design

This design covers the first two tasks of `docs/superpowers/ideas/2026-11-30-desktop-layout.md`: a page width that depends on the page, and card grids on the list pages. It also moves the instance logs from the card into a dialog, because the grids need that change.

## Intent

The web UI works on a desktop, but it is not optimal there. Every page sits in one 720px column, so a desktop screen shows few cards and much empty space. The goal is better use of a wide screen. The change is to the layout only. The cards, the actions and the phone layout stay as they are.

## Goals and non-goals

Goals:

- The Sessions list, the Instances page and the Nodes page use the width of a desktop screen and show cards in columns.
- The instance logs open in a dialog on a phone and on a desktop.

Non-goals, because other tasks in the list cover them:

- Navigation (sidebar or bottom bar).
- Master-detail sessions and the side-by-side file preview.
- The shared responsive sheet.
- Pointer density, tooltips and keyboard shortcuts.

Anti-goal: the phone layout must not change, except for the logs dialog.

## Approaches for the instance logs

Today the Logs button opens the logs under the card, as an accordion. In a grid, an open card makes its whole row taller. These approaches were considered:

1. Keep the logs in the card and align the grid items to the top. Only the open card grows, but the cards next to it get empty space under them.
2. Let an open card span the full row. The logs get the full width. But when the card opens, it jumps to a new place.
3. Open the logs in a side panel on a desktop only. This depends on the shared sheet task, and it keeps two behaviors.
4. Open the logs in a dialog on every screen size. The owner picked this approach, because one behavior for both views makes the implementation simpler. The grid never changes height, and on a desktop the logs get more width.

Two behaviors change with approach 4. Today several cards can show their logs at the same time, and with the dialog only one instance shows logs at a time. The dialog also covers the list while it is open.

## Design

### Page width

The shell keeps one column for the banners and the page, so the banners always have the same width as the page below them. A page asks for the wide column through SvelteKit page data: its `+page.ts` load returns `{ width: "wide" }`, and `Shell.svelte` reads `page.data.width`. Without that value, the column stays at 720px.

- The wide column has a maximum width of about 1536px (Tailwind `max-w-screen-2xl`).
- `/instances` and `/nodes` are wide.
- `/sessions` is wide only for the list. When the address has a `session` parameter, the load returns no width, so a single session keeps the 720px column until the master-detail task.
- All other pages keep the 720px column.

This is a call by Claude. A list of paths in the shell cannot tell the session list from a single session, because both use the `/sessions` route.

### Card grids

The lists in `GlobalSessionList.svelte`, `InstanceList.svelte` and `NodeList.svelte` become grids with columns that depend on the width of the list, through Tailwind container queries:

- One column below about 640px.
- Two columns from about 640px.
- Three columns from about 1024px.
- Four columns from about 1440px.

The grid sizes come from the container, not the window. If the list later sits in a narrower panel (master-detail), it then still works. The Instances page keeps one heading and one grid for each node, so a node with one instance has a short row. All cards in a row get the same height, and the action row of each card stays at the bottom edge of the card.

The sticky filter bar on the Sessions list stays the full width of the list.

### Logs dialog

The Logs button on an instance card opens a dialog with `InstanceLogs` in it. The dialog follows the pattern of `NewDialog`: full screen on a phone, centered on larger screens, with a width of about 48rem, so that long log lines wrap less. The dialog title names the instance. The log text uses the available height of the dialog, not the current `max-h-[40vh]`. The `open` record and `toggleLogs` in `InstanceList.svelte` go away. The button drops its chevron and `aria-expanded`, and it gets `aria-haspopup="dialog"`.

## Left to the builder

- If the values above look wrong on a real screen, the exact breakpoints and gaps.
- Whether `InstanceLogs` refreshes while the dialog is open. It keeps the current query behavior.
- The test changes: the existing tests for the logs accordion change to tests for the dialog, and `docs/web-ui.md` gets a new logs screenshot and text.
