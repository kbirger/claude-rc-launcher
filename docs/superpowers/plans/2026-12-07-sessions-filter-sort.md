# Sessions list: filter and sort Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a filter button (status, type) and a sort button (order, grouping switch) to the Sessions list bar.

**Architecture:** The rules live in one plain module, `listoptions.ts`, with unit tests. Two small menu components follow the pattern of `InstanceFilter.svelte` (a `DropdownMenu` with checkbox items). `GlobalSessionList.svelte` holds the state, saves it per tab in sessionStorage, and renders a flat grid when grouping is off.

**Tech Stack:** Svelte 5, bits-ui and shadcn-svelte `dropdown-menu`, Tailwind, vitest, `~icons/tabler/*`.

**Spec:** `docs/superpowers/specs/2026-12-07-sessions-filter-sort-design.md`

## Global Constraints

- All paths are under `web/src/lib/features/sessions/` unless stated.
- No one-letter names (lint `id-length`). Plain `button`, `input` and similar elements are not allowed outside `components/ui/`.
- Build the menus from `#lib/components/ui/dropdown-menu`. Add a missing part with `bun run shadcn-svelte add dropdown-menu` in `web/`, not by hand.
- Icons come from `~icons/tabler/<name>`.
- Run the Svelte autofixer on every changed `.svelte` file and fix every issue.
- Save state per tab in sessionStorage with a `try/catch`, like `readKeys` and `writeKeys` in `instancefilter.ts`.
- Menu labels: Status part "Busy", "Idle", "Offline". Type part "Remote control", "Server", "Background", "Terminal", "Script". Sort menu "Recent activity", "Memory, highest first", and the switch "Group by node and instance".
- Before the end, run `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check`.

## Review Focus

- An offline session has no `memory`. Under the memory sort it goes last, and ties fall back to recent activity, then id.
- Saved options that are garbage, or have unknown values (another version), give the defaults and never an empty list.
- A session from an old node has no `origin`. It never matches an origin choice, but it still matches "Remote control" when it has that flag.
- A live session with an unknown `live.status` counts as Idle, as `sessionState` does.
- When the filters match nothing, the list says so. It does not say "No session matches" with an empty text.

---

### Task 1: The filter and sort rules

**Files:**
- Create: `listoptions.ts`
- Test: `listoptions.test.ts`

**Interfaces:**
- Consumes: `sessionState`, `GlobalSession` (`./format`, `./api`), `sortSessions` (`./sessionorder`).
- Produces:
  - `type StatusKey = "busy" | "idle" | "offline"`
  - `type TypeKey = "remote-control" | "server" | "background" | "terminal" | "script"`
  - `type SortKey = "recent" | "memory"`
  - `type ListOptions = { status: StatusKey[]; type: TypeKey[]; sort: SortKey; grouped: boolean }`
  - `const DEFAULT_OPTIONS: ListOptions` (empty filters, `"recent"`, grouped true)
  - `const LIST_OPTIONS_KEY = "claude-rc-list-options"`
  - `statusOf(session: GlobalSession): StatusKey`
  - `matchesOptions(session: GlobalSession, options: ListOptions): boolean`
  - `sortRows(rows: readonly GlobalSession[], options: ListOptions): GlobalSession[]` (a new array)
  - `filterCount(options: ListOptions): number` (checked status choices plus checked type choices)
  - `isDefaultSort(options: ListOptions): boolean` (true when sort is `"recent"` and grouped is true)
  - `readOptions(): ListOptions` and `writeOptions(options: ListOptions): void`

- [ ] **Step 1: Write the failing tests** in `listoptions.test.ts`. Build rows with a small `row(partial)` helper. Tests, with these assertions:
  - `statusOf`: busy live gives `"busy"`, idle live gives `"idle"`, a live row with no status gives `"idle"`, no `live` gives `"offline"`.
  - `matchesOptions`: empty filters match every row. Status `["busy","idle"]` matches both and not an offline row. Type `["server","terminal"]` matches by `origin`. Status and type together need both to match. `"remote-control"` matches when `sessionState(session).remoteControl` is true. A row with no `origin` fails `["server"]` and passes `["remote-control"]` when it has `remoteControl: true`.
  - `sortRows` with `sort: "recent", grouped: true` gives the same order as `sortSessions` (busy, idle, offline, then newest first).
  - `sortRows` with `sort: "recent", grouped: false` orders purely by `lastActiveAt` descending, so an offline row that is newer comes before a busy older row. Ties go by id ascending.
  - `sortRows` with `sort: "memory"` (either `grouped`) orders by `memory` descending. Rows without `memory` come last, ordered by `lastActiveAt` descending, then id. The input array is not changed.
  - `filterCount` and `isDefaultSort` for the default and for a changed value.
  - `readOptions` / `writeOptions`: a round trip works. `sessionStorage` set to `"not json"`, to `{"sort":"bogus"}`, and to `{"status":["x"]}` each give `DEFAULT_OPTIONS`. Unknown keys inside `status` and `type` arrays are dropped, valid ones are kept.

- [ ] **Step 2: Run to verify failure**

Run: `bun run --cwd web vitest run src/lib/features/sessions/listoptions.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `listoptions.ts`** with the signatures above. `readOptions` validates each field and falls back per field. `matchesOptions` treats an empty array as "any".

- [ ] **Step 4: Run to verify it passes**

Run: `bun run --cwd web vitest run src/lib/features/sessions/listoptions.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/features/sessions/listoptions.ts web/src/lib/features/sessions/listoptions.test.ts
git commit -m "feat(web): rules for filtering and sorting the sessions list"
```

### Task 2: The filter and sort menus

**Files:**
- Create: `SessionFilterMenu.svelte`, `SessionSortMenu.svelte`
- Test: `SessionListMenus.component.test.ts` (follow the style of `InstanceFilter.component.test.ts`)

**Interfaces:**
- Consumes: `ListOptions`, `StatusKey`, `TypeKey`, `SortKey`, `filterCount`, `isDefaultSort` from `./listoptions`.
- Produces:
  - `SessionFilterMenu` props: `{ options: ListOptions; ontoggle: (part: "status" | "type", key: StatusKey | TypeKey) => void; onclear: () => void }`.
  - `SessionSortMenu` props: `{ options: ListOptions; onsort: (sort: SortKey) => void; ongroup: (grouped: boolean) => void }`.

- [ ] **Step 1: Write the failing tests.**
  - Filter menu: the trigger has `aria-label="Filter sessions by state and type"`. It shows no dot with the default options and shows an element with `data-active` when `filterCount > 0`. Opening it lists the two headings "Status" and "Type" and the eight labels from Global Constraints. Clicking "Busy" calls `ontoggle("status", "busy")`. Clicking "Remote control" calls `ontoggle("type", "remote-control")`. A "Clear filters" item calls `onclear`.
  - Sort menu: the trigger has `aria-label="Sort sessions"` and the `data-active` dot when `isDefaultSort` is false. Opening it shows "Recent activity" and "Memory, highest first" as radio items (the checked one has `aria-checked="true"`) and "Group by node and instance" as a checkbox item. Choosing the memory item calls `onsort("memory")`. Toggling the switch calls `ongroup(false)`.

- [ ] **Step 2: Run to verify failure**

Run: `bun run --cwd web vitest run src/lib/features/sessions/SessionListMenus.component.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement both components** on `DropdownMenu.Root`, `Trigger` (with `buttonVariants({ variant: "outline", size: "touch" })`, icon only, `tabler/filter` and `tabler/arrows-sort`), `CheckboxItem`, `RadioGroup` and `RadioItem`, `GroupHeading` and `Separator`. Items use `class="min-h-11"`. Keep the menus open while the user checks several items (`closeOnSelect={false}` on each checkbox item, if bits-ui supports it for this version; check with `bits-ui-get`). The dot is a small `span` with `data-active`. Run the Svelte autofixer on both files.

- [ ] **Step 4: Run to verify it passes**, then run `bun run --cwd web check`.

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/features/sessions/SessionFilterMenu.svelte web/src/lib/features/sessions/SessionSortMenu.svelte web/src/lib/features/sessions/SessionListMenus.component.test.ts
git commit -m "feat(web): filter and sort menus for the sessions list"
```

### Task 3: Wire the menus into the list

**Files:**
- Modify: `GlobalSessionList.svelte` (the `grid` snippet, `shown`, `narrowed`, the bar markup, the empty-state text)
- Modify: `web/src/lib/features/hosts/NodeFilter.svelte` and `InstanceFilter.svelte` (shorter labels)
- Modify: `docs/web-ui.md` (one short paragraph on the filter and sort buttons)
- Test: `GlobalSessionList.test.ts` and the tests of `NodeFilter` and `InstanceFilter` that read the old label text

**Interfaces:**
- Consumes: everything from Task 1 and Task 2. `readOptions`, `writeOptions` are called on setup and on each change.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests** in `GlobalSessionList.test.ts` (use the existing harness and `one(...)` helper):
  - With an offline and a busy session, choosing Status "Offline" in the filter menu shows only the offline card, and the count line reads "1 of 2 sessions".
  - Choosing Type "Server" keeps only rows with `origin: "server"`.
  - With two instances, the sort menu's "Memory, highest first" orders the cards inside a group by memory.
  - Switching "Group by node and instance" off removes the instance group headings, renders all cards in one grid ordered by `lastActiveAt` descending, and each card shows its `data-session-where` text ("node · instance").
  - With grouping on, the cards show no `data-session-where`.
  - The choices are still there after the list is mounted again (sessionStorage), and a broken stored value gives the default view.
  - Filters that match nothing show "No session matches the filters." When a text filter is also set, the old message with the text remains.
  - Node and Instances buttons read "Nodes" and "Instances" with no choice, and "Nodes: name" or "Instances: 2 of 5" with a choice. Update the existing assertions that expect "Nodes: all" and "Instances: all".

- [ ] **Step 2: Run to verify failure**

Run: `bun run --cwd web vitest run src/lib/features/sessions/GlobalSessionList.test.ts`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement.**
  - State: `let options = $state(readOptions())`, with a `setOptions(next: ListOptions)` that assigns and calls `writeOptions`. Toggle handlers build the next options from `toggleKey`.
  - `shown` becomes `sortRows(sorted.filter(...existing checks..., matchesOptions(entry, options)), options)`. Keep `sorted` for `options` (the instance menu) as it is.
  - `narrowed` is also true when `filterCount(options) > 0`.
  - The `grid` snippet takes a second parameter `where: boolean`. Grouped rendering and the one-instance mode pass `false`. The flat mode (`!options.grouped` and not `filtered`) renders `grid(shown, true)` in place of the groups.
  - Place `SessionFilterMenu` and `SessionSortMenu` after the Instances menu in the bar's flex row, each in a `shrink-0` wrapper. Shorten the labels in `NodeFilter.svelte` and `InstanceFilter.svelte` as in the spec, and keep `aria-label`.
  - Add the paragraph to `docs/web-ui.md`, in plain words, in the section about the Sessions list.

- [ ] **Step 4: Run to verify it passes**

Run: `bun run --cwd web vitest run src/lib/features/sessions src/lib/features/hosts`
Expected: PASS.

- [ ] **Step 5: Run the full checks** from Global Constraints and the Svelte autofixer on every changed `.svelte` file. Expected: all pass with no new warnings.

- [ ] **Step 6: Commit**

```bash
git add -A web docs
git commit -m "feat(web): filter and sort the sessions list"
```
