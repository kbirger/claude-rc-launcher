# Session List Through EntityCard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The session list rows use the shared `EntityCard`. Play and stop sit in its `actionsEnd` strip. The whole card opens the session view.

**Architecture:** `EntityCard` gains an optional `href`. With it, the title is a link whose overlay covers the card, and the action strip sits above the overlay. `SessionCard` then renders `EntityCard` and passes its parts as snippets, as `InstanceList` does.

**Tech Stack:** Svelte 5 with SvelteKit, Tailwind with tailwind-merge, vitest with jsdom, Playwright with Chromium for the browser check.

**Spec:** `docs/superpowers/specs/2026-11-28-session-stop-design.md`, section "Revision 2026-11-28: the list buttons through EntityCard".

## Global Constraints

- Work in `/root/git/claude-rc-launcher.bg-v034`, on branch `feat/background-remote-control-v034`. Run `export PATH=$HOME/.bun/bin:$PATH` before any `bun` command.
- The instance list and the node list must look and behave exactly as before. They pass no `href`.
- Keep every string, aria-label and behavior of the current session list. This covers the labels and rules of play and stop and the "Stop and restart" dialog. It also covers the disabled state while a call runs, the error alerts above the list, and the reader view without buttons.
- Stage files by name. Never commit `.claude/` or `.superpowers/`. End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A click on a disabled button while a call runs. Expected: the session view does not open. Test: Task 2 browser check, and Task 1 `a disabled strip button stays above the overlay`.
2. The Remote Control icon in `status`. Expected: a tap on it opens the session. Test: Task 2 browser check.
3. The instance list after the change. Expected: no visual or behavior change. Test: Task 1 `without href the title is a plain heading`, and the existing `InstanceList` tests.

---

### Task 1: `href` in `EntityCard`

**Files:**
- Modify: `web/src/lib/components/EntityCard.svelte`, `web/src/lib/components/EntityCardHarness.svelte`
- Test: `web/src/lib/components/EntityCard.test.ts`

**Interfaces:**
- Produces: `EntityCard` prop `href?: string`. With it, the heading holds an `<a href={href}>` around the title. The link has a stretched overlay (`after:absolute after:inset-0`), and the card root is its positioned ancestor. The action strip sits above the overlay (`relative z-10`). Its disabled buttons keep pointer events (`disabled:pointer-events-auto`, as in the first version). The `status` content must not block the overlay. So, if `href` is set, its wrapper gets `pointer-events-none`. Without `href`, the markup is unchanged.

- [ ] **Step 1: Write the failing tests** in `EntityCard.test.ts`, through `EntityCardHarness.svelte` (add an `href` prop that it passes on):
  - `with href the title is a link to it`: the heading contains `a[href="/x"]` with the title text.
  - `without href the title is a plain heading`: no `a` element in the card.
  - `the root is the positioned ancestor of the overlay`: with `href`, the card root has the `relative` class.
  - `a disabled strip button stays above the overlay`: with `href` and the `actionsEnd` slot, the strip has `relative` and `z-10`, and a disabled button in it has `disabled:pointer-events-auto`.
  - `the strip buttons are not inside the link`: no strip button has an `a` ancestor.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/components/EntityCard`. Expected: FAIL.
- [ ] **Step 3: Implement** `href` in `EntityCard.svelte`.
- [ ] **Step 4: Run the tests.** The same command, then `bun run --cwd web test -- src/lib/features/instances src/lib/features/hosts` and `bun run --cwd web check`. Expected: PASS, with no change in the instance and node list tests.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): EntityCard can link the whole card to an address"`

### Task 2: `SessionCard` renders `EntityCard`

**Files:**
- Modify: `web/src/lib/features/sessions/SessionCard.svelte`. If the card's props change, modify `GlobalSessionList.svelte` too.
- Test: `web/src/lib/features/sessions/GlobalSessionList.test.ts`

**Interfaces:**
- Consumes: Task 1 (`EntityCard` with `href`).
- `SessionCard` keeps its props (`session`, `now`, `where`, `canWrite`, `busy`, `onstart`, `onstop`). It renders `EntityCard` with these parts:
  - `href={sessionsHref(...)}`, `title` (the session title, or `Untitled session` in muted text) and `titleText`.
  - `status`: the status dot, or the Remote Control icon with the dot on its corner.
  - `subtitle`: the node and instance line, only with `where`.
  - `children`: the details line.
  - `actionsEnd`: play and stop as `Button variant="ghost" size="icon"`, as in `InstanceList.svelte`. If the row has no button, `actionsEnd` is not passed.

- [ ] **Step 1: Update the tests** in `GlobalSessionList.test.ts`. Remove the checks that pin the first version's markup (`Card.Action` in `Card.Header`, `data-slot="card-action"`). Keep or add these checks:
  - The buttons are not inside the link, and a click on a button reaches no link listener.
  - The title link has the `sessionsHref` of the session.
  - The buttons sit in the strip (`[data-slot="entity-card-actions"]`), and a reader sees no strip.
  - All the existing play, stop, dialog and alert tests still pass.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/features/sessions`. Expected: the strip tests FAIL.
- [ ] **Step 3: Implement** the new `SessionCard`. Remove the old `Card` markup and the classes that only served it.
- [ ] **Step 4: Run the tests.** The same command, then the full `bun run --cwd web test`, `bun run --cwd web check`, and eslint on the changed files (0 problems). Expected: all pass.
- [ ] **Step 5: Browser check.** Rebuild the real-browser check of the first version in `/root/git/claude-rc-launcher.bg-v034/.superpowers/` (not in the repo): build the web app, serve the build folder with a few lines of Bun, and answer every `/api/...` request with fixtures through Playwright's `page.route`. Use a writer user, one node, and four sessions: inactive, live background with Remote Control, live server session (v5 id, `entrypoint` does not reach the web), live terminal session. Playwright and Chromium are pre-installed. Do not install them. Check with real mouse clicks at element centers:
  - These open the session view: the title, the details line, the Remote Control icon, an empty part of the card.
  - These do not: play, stop, and a disabled play or stop while the call hangs.
  - On the instance list page, the existing buttons still work and the card has no link.
  Take screenshots of the session list at 390 px and at desktop width (deviceScaleFactor 1), named `list-phone.png` and `list-desktop.png`, in the same folder.
- [ ] **Step 6: Commit.** `git commit -m "feat(web): session list rows use EntityCard, with play and stop in its strip"`
