# Session Groups and Instance Filter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Group the Sessions list by node and instance, with collapsible instance groups, and add an Instances filter.

**Architecture:** Two pure modules in `web/src/lib/features/sessions/` hold the logic: `sessiongroups.ts` builds the groups, `instancefilter.ts` holds the filter keys and the `sessionStorage` helpers. A new `InstanceFilter.svelte` mirrors `NodeFilter.svelte`. `GlobalSessionList.svelte` wires them together.

**Tech Stack:** Svelte 5 (runes), SvelteKit, Tailwind 4, shadcn-svelte dropdown menu (Bits UI), Vitest with jsdom, Bun.

**Spec:** `docs/superpowers/specs/2026-11-30-session-grouping-design.md`

## Global Constraints

- No server or API change.
- The list of one instance (address with `host` and `instance`) does not change: no groups, no Instances filter.
- Storage: `sessionStorage`, keys `claude-rc-instances` (filter) and `claude-rc-session-groups` (collapsed groups). Missing or blocked storage must not break the view.
- A group key is `` `${hostId}|${instanceId}` ``.
- Group order: nodes in the order of `hosts` (unknown nodes last, by name), instances by name then id. Rows keep the `sortSessions` order.
- Svelte files: follow `.claude/rules/svelte.md`. Run the `svelte-autofixer` MCP tool on each changed `.svelte` file until it reports no issues.
- Before you finish: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Bun is in `~/.bun/bin`.

## Review Focus

- A filter selection from an earlier visit names an instance that has no sessions now: the list must show all instances, not an empty list. (Task 2 test `pruneKeys`, Task 4 test "stale instance selection".)
- The node filter hides the node of a selected instance: that instance must not stay as a hidden narrowing. (Task 4 test "node filter wins".)
- Two nodes have an instance with the same id: the groups and the filter must keep them apart. (Task 1 and Task 2 tests use the same instance id on two hosts.)
- The text filter matches nothing inside a collapsed group: the count line must still be right and the group heading must not show for zero rows. (Task 1 builds groups from the filtered rows only.)
- A session's row moves from idle to busy while its group is collapsed: the heading's running count must update. (Task 4 test "running count".)

---

### Task 1: Group builder

**Files:**
- Create: `web/src/lib/features/sessions/sessiongroups.ts`
- Test: `web/src/lib/features/sessions/sessiongroups.test.ts`

**Interfaces:**
- Consumes: `GlobalSession` from `./api`, `sessionState` from `./format`.
- Produces:
  ```ts
  export type InstanceGroup = { key: string; id: string; name: string; rows: GlobalSession[]; running: number };
  export type NodeGroup = { id: string; name: string; instances: InstanceGroup[] };
  export const groupKey = (host: string, instance: string): string => `${host}|${instance}`;
  export function groupSessions(rows: readonly GlobalSession[], hostOrder: readonly string[]): NodeGroup[];
  ```

- [ ] **Step 1: Write the failing tests** in `sessiongroups.test.ts`:
  - `groupSessions` with rows on hosts `b` and `a` and `hostOrder = ["b", "a"]` returns node ids `["b", "a"]`.
  - A host not in `hostOrder` comes after the known ones; two unknown hosts sort by name.
  - Instances `zeta` and `alpha` on one host come out as `["alpha", "zeta"]`.
  - The same instance id `"x"` on hosts `a` and `b` gives two groups with keys `"a|x"` and `"b|x"`.
  - Rows inside a group keep their input order (pass three rows, expect the same ids in the same order).
  - `running` counts rows with `live` set (`{ live: { status: "busy", remoteControl: true } }` and `{ live: { status: "idle", remoteControl: true } }` count, a row without `live` does not): expect `2` of `3`.
  - An empty input gives `[]`.
- [ ] **Step 2: Run** `cd web && bun --bun vitest run src/lib/features/sessions/sessiongroups.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `groupKey` and `groupSessions` in `sessiongroups.ts`. Build maps in one pass, then sort nodes by `hostOrder.indexOf` (−1 goes last, then `localeCompare` on name) and instances by `localeCompare` on name, then id.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): group sessions by node and instance`.

### Task 2: Filter keys and storage

**Files:**
- Create: `web/src/lib/features/sessions/instancefilter.ts`
- Test: `web/src/lib/features/sessions/instancefilter.test.ts`

**Interfaces:**
- Consumes: `NodeGroup` from Task 1.
- Produces:
  ```ts
  export const INSTANCE_FILTER_KEY = "claude-rc-instances";
  export const GROUPS_KEY = "claude-rc-session-groups";
  export const toggleKey = (selected: readonly string[], key: string): string[];
  /** The keys that are options now. The rest are ignored. */
  export const pruneKeys = (selected: readonly string[], options: readonly NodeGroup[]): string[];
  export const inInstances = (selected: readonly string[], key: string): boolean; // empty: all
  export function readKeys(storageKey: string): string[];
  export function writeKeys(storageKey: string, keys: readonly string[]): void;
  ```

- [ ] **Step 1: Write the failing tests**:
  - `toggleKey(["a|x"], "a|x")` is `[]`, `toggleKey([], "a|x")` is `["a|x"]`.
  - `pruneKeys(["a|x", "b|x", "gone|y"], groups)` with groups that hold `a|x` only is `["a|x"]`.
  - `inInstances([], "a|x")` is true, `inInstances(["b|x"], "a|x")` is false.
  - `writeKeys(GROUPS_KEY, ["a|x"])` then `readKeys(GROUPS_KEY)` is `["a|x"]`.
  - `readKeys` returns `[]` when the stored value is `"{"`, `"5"` or `'[1]'`.
  - `readKeys` and `writeKeys` do not throw when `sessionStorage.getItem` / `setItem` throw (`vi.spyOn(Storage.prototype, ...)`).
- [ ] **Step 2: Run** `cd web && bun --bun vitest run src/lib/features/sessions/instancefilter.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the functions. Copy the guard and `try`/`catch` style of `web/src/lib/features/hosts/nodefilter.ts`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): instance filter keys and saved group state`.

### Task 3: Instances menu

**Files:**
- Create: `web/src/lib/features/sessions/InstanceFilter.svelte`
- Test: `web/src/lib/features/sessions/InstanceFilter.test.ts` (copy the mount style of `web/src/lib/features/hosts/NodeFilter.test.ts`)

**Interfaces:**
- Consumes: `NodeGroup` from Task 1.
- Produces: component with props `{ groups: NodeGroup[]; selected: string[]; ontoggle: (key: string) => void; onclear: () => void }`.

- [ ] **Step 1: Write the failing tests**:
  - With 2 instances and `selected = []` the button text is "Instances: all" and its `aria-label` is "Filter by instance".
  - With `selected = ["a|x"]` the button text is "Instances: <name of a|x>".
  - With 3 instances and 2 selected the text is "Instances: 2 of 3".
  - With 1 instance the component renders nothing.
  - Open the menu: it has "All instances", one label per node with the node name, and one checkbox item per instance. Clicking an item calls `ontoggle("a|x")`. Clicking "All instances" calls `onclear`.
- [ ] **Step 2: Run** `cd web && bun --bun vitest run src/lib/features/sessions/InstanceFilter.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the component like `NodeFilter.svelte`: `DropdownMenu.Root`, outline `touch` trigger with a chevron, `CheckboxItem class="min-h-11"`, `Separator` and `Label` per node. No status dot.
- [ ] **Step 4: Run** the test and `svelte-autofixer`. Expected: PASS and no issues.
- [ ] **Step 5: Commit** `feat(web): Instances filter menu`.

### Task 4: Grouped list

**Files:**
- Modify: `web/src/lib/features/sessions/GlobalSessionList.svelte`
- Modify: `web/src/lib/features/sessions/GlobalSessionList.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces: no new props. `GlobalSessionList` keeps its current props.

Behavior (from the spec):
- `options = groupSessions(sortSessions(scoped), hosts.map(h => h.id))`, where `scoped` is the node-filtered list as today.
- `instances` state starts from `readKeys(INSTANCE_FILTER_KEY)`. `active = pruneKeys(instances, options)`. Rows pass when `inInstances(active, groupKey(...))` and `globalMatches`.
- `groups = groupSessions(shown, hostOrder)`, where `shown` is the sorted rows after both filters.
- `closed` state starts from `readKeys(GROUPS_KEY)`. Toggling a group writes it back.
- Count line: "X of Y sessions" when `filter` or `active.length` narrows. Y is `scoped.length`.
- One instance (`filtered`): keep today's markup (one `CardGrid`, `where={false}`, no Instances menu).
- Node heading only when `hosts.length > 1`. Instance heading: a `<button>` with `aria-expanded`, `aria-controls` set to the id of the grid, a chevron (`chevron-down` / `chevron-right`), the name, "N running" in green when N > 0, the total in a muted badge. The straight line goes on the wrapper `div` (`border-b`), not on the rounded button.
- Cards in groups: `where={false}`.
- Filter bar: Nodes and Instances buttons in one row. The text filter shares that row from `sm` up, except in `pane` mode, where it always has its own row.

- [ ] **Step 1: Update and add tests** in `GlobalSessionList.test.ts`:
  - Fix existing tests that assumed one flat grid or the "where" line on cards.
  - "groups": rows on `local` (instances `inst-01`, `inst-02`) and `nas` give headings "hub" then "Basement NAS", and `inst-01` before `inst-02`.
  - "running count": an instance with one busy and one stopped row shows "1 running" and "2".
  - "collapse": clicking an instance heading hides its cards, sets `aria-expanded="false"`, and `sessionStorage["claude-rc-session-groups"]` holds its key. A new mount reads it and starts collapsed.
  - "instance filter": selecting `local|<id>` in the menu leaves only that group and the count says "1 of 3 sessions".
  - "stale instance selection": `sessionStorage["claude-rc-instances"] = '["gone|zz"]'` shows all rows.
  - "node filter wins": `nodes = ["nas"]` with a saved selection on `local` shows the `nas` rows.
  - "one instance": `showOne(...)` has no Instances button and no instance heading button.
  - "one node": with `hosts` of one entry there is no node heading.
  - Clear `sessionStorage` in `afterEach`.
- [ ] **Step 2: Run** `cd web && bun --bun vitest run src/lib/features/sessions/GlobalSessionList.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the changes in `GlobalSessionList.svelte`.
- [ ] **Step 4: Run** the test file and `svelte-autofixer`. Expected: PASS and no issues.
- [ ] **Step 5: Commit** `feat(web): group the Sessions list and filter it by instance`.

### Task 5: Full checks and screenshots

- [ ] **Step 1: Run** `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check` from the worktree root. Expected: all pass. If a test fails, run it at `origin/main` before you call it a sandbox failure.
- [ ] **Step 2: Screenshots.** Port 8080 is taken on this machine. Run the fake API on port 18080 (`/tmp/sg-shot/fake.ts`), point the Vite proxy at 18080 for the run only (do not commit it), and run `/tmp/sg-shot/shot.cjs` with `NODE_PATH=/root/scratch/rc-mock/node_modules`. Add a 1440px shot with a session open (the pane). Check: the instance heading line on a phone is straight; the text filter has its own row on a phone and in the pane.
- [ ] **Step 3: Copy** the screenshots to `docs/superpowers/screenshots/2026-11-30-session-grouping/` in the main checkout (not committed), and revert the Vite proxy change.
