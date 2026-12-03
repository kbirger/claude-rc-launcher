# Update Gating Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route every web UI update through the Updates page, and gate it on markers in the release notes.

**Architecture:** `cliff.toml` writes two marker sections into the release notes. The server turns their headings into the flags `breaking` and `manual`. A pure web module maps each pending version range to a gate state that the Updates page obeys.

**Tech Stack:** git-cliff 2.14.2, Bun, Hono, SvelteKit (Svelte 5), TanStack Query, shadcn-svelte.

**Spec:** `docs/superpowers/specs/2026-12-03-update-gating-design.md`

## Global Constraints

- Footers: `BREAKING CHANGE:` and `MANUAL-UPDATE:` (the second in any letter case).
- Headings, exact: `### Breaking changes`, `### Manual update`.
- Button and tick text, exact: `View updates`, `I read the steps`. Manual command: `claude-rc node update`.
- No lock in the CLI or the hub update routes.
- Follow `CLAUDE.md`: file tools for code, Svelte autofixer, shadcn-svelte components only.
- Before the end: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Run `export PATH="$HOME/.bun/bin:$PATH"` first.

## Review Focus

- A step line such as `Note: do X` inside a footer starts a new footer and cuts the steps. Task 1 documents the rule and pins the behavior.
- A GitHub body with CRLF line ends must still set the flags (Task 2).
- A node that reports no version must need the tick, not pass freely (Task 3).
- A new latest release while the page is open must clear the tick (Task 4).
- The notes of one node fail while the others load: `Update all nodes` needs the tick (Task 3).

---

### Task 1: Markers in the release notes

**Files:** Modify `cliff.toml`, `CLAUDE.md` (section `## Releases`), `docs/development.md` (section on commit messages). Test: `server/test/cliff.test.ts`.

**Produces:** the two headings in release bodies.

- [ ] **Step 1: Write the failing tests** in `server/test/cliff.test.ts`. The `repo` helper passes each string to `git commit -m`, so a footer goes after `\n\n` in the same string.

```ts
const notes = (...commits: string[]) => cliff(repo([["feat: old"], commits]), ["--unreleased", "--tag", "v0.23.0"]);

test("writes the BREAKING CHANGE steps, also for a skipped type", () => {
  const out = notes("chore: drop key\n\nBREAKING CHANGE: the key is gone.\n1. Remove it.");
  expect(out).toContain("### Breaking changes\n- the key is gone.\n  1. Remove it.");
  expect(out).toContain("### Other\n- Drop key");
});
test("a bare ! shows the subject, also for a skipped type", () => {
  const out = notes("ci!: new runner");
  expect(out).toContain("### Breaking changes\n- new runner");
  expect(out).toContain("### Other");
});
test("writes MANUAL-UPDATE steps in any letter case", () => {
  const out = notes("ci: runner\n\nManual-Update: run the command.");
  expect(out).toContain("### Manual update\n- run the command.");
});
test("words in a subject make no section", () => {
  const out = notes("fix: mention MANUAL-UPDATE and BREAKING CHANGE");
  expect(out).not.toContain("### Breaking changes");
  expect(out).not.toContain("### Manual update");
});
test("a 'Word: text' line ends a footer", () => {
  const out = notes("fix: a\n\nMANUAL-UPDATE: first.\nNote: second.");
  expect(out).toContain("### Manual update\n- first.");
  expect(out).not.toContain("second.");
});
```

Also add the squash shape that GitHub makes:

```ts
test("a footer in a squash message ends where the next commit starts", () => {
  const out = notes(
    "feat: a (#9)\n\n* feat: a\n\nBREAKING CHANGE: move it.\n\nMANUAL-UPDATE: run it.\n\n* docs: later\n\n---------\n\nCo-authored-by: X <x@y>",
  );
  expect(out).toContain("### Breaking changes\n- move it.\n\n### Manual update\n- run it.\n");
  expect(out).not.toContain("docs: later");
  expect(out).not.toContain("---");
});
```

- [ ] **Step 2:** Run `bun test server/test/cliff.test.ts`. Expected: the new tests fail, except the subject test.
- [ ] **Step 3: Change `cliff.toml`.** This was tried with git-cliff 2.14.2. Put this at the start of `body`, before the `{% for group` loop:

```
{% set breaking = commits | filter(attribute="breaking", value=true) %}\
{% if breaking %}### Breaking changes
{% for commit in breaking %}\
- {{ commit.breaking_description | split(pat="\n\n* ") | first | split(pat="\n---------") | first | trim | indent(prefix="  ") }}
{% endfor %}
{% endif %}\
{% set_global manual = [] %}\
{% for commit in commits %}{% for footer in commit.footers | default(value=[]) %}{% if footer.token | upper == "MANUAL-UPDATE" %}{% set_global manual = manual | concat(with=footer.value) %}{% endif %}{% endfor %}{% endfor %}\
{% if manual %}### Manual update
{% for step in manual %}\
- {{ step | split(pat="\n\n* ") | first | split(pat="\n---------") | first | trim | indent(prefix="  ") }}
{% endfor %}
{% endif %}\
```

In `commit_parsers`, add these three lines after the `^perf` line and before the skip line:

```toml
  { footer = "^(?i)manual-update", group = "<!-- 3 -->Other" },
  { footer = "^BREAKING[ -]CHANGE", group = "<!-- 3 -->Other" },
  { message = '^\w+(\([^)]*\))?!:', group = "<!-- 3 -->Other" },
```

- [ ] **Step 4:** Run `bun test server/test/cliff*.test.ts`. Expected: PASS.
- [ ] **Step 5: Document the footers** in `CLAUDE.md` and `docs/development.md`. State all of these:
  - A breaking commit has a `BREAKING CHANGE:` footer that says what broke and lists the steps.
  - A commit has a `MANUAL-UPDATE:` footer, with the steps, when the web UI must not run the update.
  - The footer text ends at a blank line followed by `* `, so steps use numbered or `-` lists.
  - A breaking pull request also has `!` in its title.
- [ ] **Step 6:** Commit: `feat(release): write breaking and manual update steps into the notes`.

### Task 2: Server flags

**Files:** Modify `server/src/updates/releaselist.ts`. Test: `server/test/updates/releaselist.test.ts`, and fix the expected objects in `server/test/app.releasenotes.test.ts`. Modify `docs/api.md` if it lists the route.

**Produces:** `interface ReleaseNotes { releases: ReleaseNote[]; complete: boolean; breaking: boolean; manual: boolean }`.

- [ ] **Step 1: Write the failing tests.** `setup` takes `body` on each release.

```ts
test("flags come from heading lines in the range, with CRLF too", async () => {
  const releaseNotes = await setup([
    { tag_name: "v0.22.2", body: "### Breaking changes\r\n- x\r\n" },
    { tag_name: "v0.22.1", body: "### Manual update\n- y" },
    { tag_name: "v0.22.0", body: "" },
  ]).list.between("0.22.0", "0.22.2");
  expect(releaseNotes).toMatchObject({ breaking: true, manual: true });
});
test("a heading outside the range or inside a line sets no flag", async () => {
  const releaseNotes = await setup([
    { tag_name: "v0.22.1", body: "- about ### Manual update\n  ### Breaking changes" },
    { tag_name: "v0.22.0", body: "### Manual update" },
  ]).list.between("0.22.0", "0.22.1");
  expect(releaseNotes).toMatchObject({ breaking: false, manual: false });
});
test("an incomplete range keeps the flags it found", async () => {
  const releaseNotes = await setup([{ tag_name: "v0.22.1", body: "### Manual update" }]).list.between("0.21.0", "0.22.1");
  expect(releaseNotes).toMatchObject({ complete: false, manual: true });
});
```

- [ ] **Step 2:** Run `bun test server/test/updates/releaselist.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Match `/^### Breaking changes[ \t]*\r?$/m` and `/^### Manual update[ \t]*\r?$/m` over the filtered `releases`. Every other return of `between` gives both flags as `false`.
- [ ] **Step 4:** Run `bun test server/test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(server): flag breaking and manual updates in the release notes`.

### Task 3: Gate logic

**Files:** Create `web/src/lib/features/updates/updategate.ts` and `updategate.test.ts`. Modify `api.ts` (add `breaking: boolean; manual: boolean` to `ReleaseNotes`) and the test fixtures that then fail type checks.

**Consumes:** `HostInfo`, `isBehind` and `releaseOf` from `../../shared/version`.

**Produces:**

```ts
export type Range = { from: string; to: string };
export type Gate = "open" | "loading" | "review" | "unknown" | "locked";
/** `from` is the older of the service and the client version. Undefined when neither can be compared. */
export function pendingRange(host: HostInfo, target: string): Range | undefined;
export function gateOf(range: Range | undefined, query: { data?: ReleaseNotes; isError: boolean }): Gate;
/** Precedence: locked, loading, unknown, review, open. */
export function combineGates(gates: Gate[]): Gate;
```

- [ ] **Step 1: Write the failing tests.** `notes(over)` builds `{ releases: [], complete: true, breaking: false, manual: false, ...over }`.

```ts
const host = (item: Partial<HostInfo>): HostInfo => ({ id: "n1", name: "n", status: "ok", ...item });
const range = { from: "1.0.0", to: "1.1.0" };
const gate = (over: Partial<ReleaseNotes>) => gateOf(range, { data: notes(over), isError: false });

test("pendingRange starts at the older of service and client", () => {
  expect(pendingRange(host({ version: "1.1.0", clientVersion: "1.0.0" }), "1.2.0")).toEqual({ from: "1.0.0", to: "1.2.0" });
  expect(pendingRange(host({}), "1.2.0")).toBeUndefined();
  expect(pendingRange(host({ version: "dev" }), "1.2.0")).toBeUndefined();
});
test("gateOf", () => {
  expect(gate({})).toBe("open");
  expect(gate({ breaking: true })).toBe("review");
  expect(gate({ breaking: true, manual: true })).toBe("locked");
  expect(gate({ complete: false })).toBe("unknown");
  expect(gate({ complete: false, breaking: true })).toBe("review");
  expect(gate({ complete: false, manual: true })).toBe("locked");
  expect(gateOf(range, { isError: false })).toBe("loading");
  expect(gateOf(range, { isError: true })).toBe("unknown");
  expect(gateOf(undefined, { isError: false })).toBe("unknown");
});
test("combineGates", () => {
  expect(combineGates(["open", "review", "locked"])).toBe("locked");
  expect(combineGates(["open", "unknown"])).toBe("unknown");
  expect(combineGates(["review", "loading"])).toBe("loading");
  expect(combineGates([])).toBe("open");
});
```

- [ ] **Step 2:** Run `bun run --cwd web test updategate`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the three functions.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(web): work out the gate of a pending update`.

### Task 4: Updates page and notice

**Files:**
- Create: `web/src/lib/features/updates/NotesList.svelte` (the release list and its markdown rendering, moved out of `ReleaseNotes.svelte`), `updategate.component.test.ts`.
- Modify: `ReleaseNotes.svelte`, `UpdateBanner.svelte`, `UpdateBannerHarness.svelte`, `web/src/routes/updates/+page.svelte`.
- Add, if missing: `bun run shadcn-svelte add checkbox` in `web/` (change its icon import to `~icons/lucide/...`).

**Consumes:** Task 3 functions, `releaseNotesQuery(from, to)`.

**Produces:** `NotesList` props `{ releases: ReleaseNote[] }`. `UpdateBanner` loses the props `start` and `onstarted`. The harness takes `{ hosts, full?, onrun? }`.

- [ ] **Step 1: Write the failing component tests.** Mock `getReleaseNotes` as `releasenotes.component.test.ts` does, and copy its mount and `settle` helpers. Cases:
  - `"the notice has one View updates link and no update button"`: `full={false}` with a stale hub and a stale node. Exactly one link `View updates` with an `href` that ends in `/updates`. No text `Update hub` or `Update all nodes`.
  - `"breaking: notes show and the button needs the tick"`: `Update hub` is disabled, the release body shows. After a click on `I read the steps`, it is enabled and a click calls `onrun("local", undefined)`.
  - `"manual: locked, no tick"`: the button is disabled, no `I read the steps`, text contains `claude-rc node update`.
  - `"failed notes need the tick"`: the query rejects, the tick shows, the button is enabled after it.
  - `"one locked node locks Update all nodes"`: two nodes with different versions. The other node keeps an enabled button.
  - `"a new target clears the tick"`: tick, change the hub `target` prop, the button is disabled again.
- [ ] **Step 2:** Run `bun run --cwd web test updategate.component`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `UpdateBanner`, use one `NotesProbe` component with `createQuery` for each of (`createQueries` crashes with the refresh bar) the pending ranges (hub and each node of `node-update`). Enable a query only when `full` is set and the range is defined.
  - Give these queries `staleTime: 60_000` in place of the one from `releaseNotesQuery`, so a heading that is added on GitHub later takes effect without a reload.
  - Keep ticks in a `$state` record keyed `` `${id}:${from}:${to}` ``. Do not save them.
  - A button is enabled for `open`, or for `review` and `unknown` when its own tick is set. `Update all nodes` needs every needed row tick and no `loading` or `locked` row.
  - For `review` and `locked`, show `NotesList` above the button.
  - The short form renders one `Button href={resolve("/updates")}` labelled `View updates` when an item is `hub-update` or `node-update` and `canRun`. It has no per item buttons.
  - Remove `start`, `onstarted`, their effect, and the `?start` code and `goto` import in the route.
- [ ] **Step 4:** Run `bun run --cwd web test` and the Svelte autofixer on each changed `.svelte` file. Expected: PASS, no issues.
- [ ] **Step 5:** Commit: `feat(web): gate updates on the release notes`.

### Task 5: Nodes page and docs

**Files:** Modify `web/src/lib/features/hosts/NodeList.svelte`, `NodeList.test.ts`, `web/src/routes/nodes/+page.svelte`, `docs/updates.md`, `docs/web-ui.md`.

**Produces:** the `NodeList` prop `onupdate` becomes `updateHref?: string`.

- [ ] **Step 1: Change the tests** in `NodeList.test.ts`. For an outdated node with `updateHref="/updates"`, the control `Update <name>` is a link with that `href`, and no dialog opens. Without `updateHref`, there is no control. Delete the tests of the confirm dialog and of update errors.
- [ ] **Step 2:** Run `bun run --cwd web test NodeList`. Expected: FAIL.
- [ ] **Step 3: Implement.** The page passes `shell.can("admin") ? resolve("/updates") : undefined`. Delete its update mutation and `updateNode`. Delete the update state in `NodeList` that is then unused.
- [ ] **Step 4:** Run `bun run --cwd web test`. Expected: PASS.
- [ ] **Step 5: Update the docs.** Describe `View updates`, the link on the Nodes page, the tick, the lock and the command, the incomplete-notes case, and that the CLI is not locked. Remove the text about the two banner buttons.
- [ ] **Step 6:** Run all four checks from Global Constraints. Expected: PASS.
- [ ] **Step 7:** Commit: `feat(web): send node updates to the Updates page`.
