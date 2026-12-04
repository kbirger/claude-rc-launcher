# Settings group and Access requests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Settings group in the menu with three views, and a separate "Access requests" view.

**Architecture:** New SvelteKit routes `/access` and `/settings/{appearance,notifications,ssh}`. The SSH page loses its requests and notification parts. The routes `/ssh` and `/appearance` are removed.

**Tech Stack:** SvelteKit, Svelte 5, shadcn-svelte, TanStack Query, Vitest, Bun.

**Spec:** `docs/superpowers/specs/2026-12-03-settings-and-access-requests-design.md`

## Global Constraints

- No redirects. No `/ssh` or `/appearance` page link stays. API paths under `/api/ssh` and `/ssh` of the API do not change.
- Labels, exactly: `Access requests`, `Settings`, `Appearance`, `Notifications`, `SSH access`.
- Admin rules do not change. A user who is not an admin sees Settings with `Appearance` only.
- No new settings, no test notification, no change to the approval steps or server API routes.
- Use components from `web/src/lib/components/ui/`. Add a missing one with `bun run shadcn-svelte add <name>` in `web/`.
- Run the Svelte autofixer on each changed `.svelte` and `.svelte.ts` file.
- Web tests: `bun run --cwd web test`. Before each commit also `bun run --cwd web check` and `bun run lint`.

## Review Focus

- A reload or a direct visit of `/settings/ssh?target=<id>` on the built binary loads the app with its styles and keeps `target` (Task 3, hand check).
- A sudo request waits and SSH access is not set up: the badge and `/access` still show it (Task 2).
- Notifications in a browser without push: the view says so and is not empty (Task 1).
- A saved `ssh-sections` value with the old names `requests` or `settings` opens no error and keeps the valid names (Task 3).
- A user who is not an admin types `/settings/notifications`: a message shows, and no push route is called (Task 1).

---

### Task 1: Settings group, Appearance and Notifications views

**Files:**
- Modify: `web/src/lib/shell/nav.ts`, `AppSidebar.svelte`, `MenuSheet.svelte`, `web/src/lib/features/push/NotifySwitch.svelte`, `web/src/lib/features/ssh/SshPage.svelte`
- Move: `web/src/routes/appearance/+page.svelte` to `web/src/routes/settings/appearance/+page.svelte`
- Create: `web/src/lib/features/push/NotificationsPage.svelte` (and a test harness), `web/src/routes/settings/notifications/+page.svelte`
- Test: `web/src/lib/shell/nav.test.ts`, `MenuSheet.test.ts`, `AppSidebar.test.ts`, `web/src/lib/features/push/NotifySwitch.test.ts`, new `NotificationsPage.test.ts`, `web/src/lib/features/ssh/SshPage.test.ts`

**Interfaces:**
- Produces, in `nav.ts`:
  - `type NavLink = { href: ResolvedPathname; label: string; icon: typeof Messages; also?: ResolvedPathname }`
  - `type NavGroup = { label: string; icon: typeof Messages; children: NavLink[] }`
  - `type NavEntry = NavLink | NavGroup`
  - `navItems(isAdmin: boolean): NavEntry[]`
  - `isActive(item: NavLink, pathname: string): boolean`
- Produces: `NotificationsPage` with prop `canAdmin: boolean`.

- [ ] **Step 1: Write the failing tests**

```ts
// nav.test.ts
const shape = (admin: boolean) =>
  navItems(admin).map((e) => ("children" in e ? [e.label, e.children.map((c) => c.label)] : e.label));

test("a non-admin has Settings with Appearance only", () => {
  expect(shape(false)).toEqual(["Sessions", "Instances", "Nodes", "Updates", ["Settings", ["Appearance"]]]);
});

test("an admin has the three settings views", () => {
  expect(shape(true)).toEqual([
    "Sessions", "Instances", "Nodes", "Updates",
    ["Settings", ["Appearance", "Notifications", "SSH access"]],
  ]);
});
```

In `MenuSheet.test.ts` and `AppSidebar.test.ts`:
- The Settings button is closed (`aria-expanded="false"`) on `/sessions`, and a click shows the links.
- It is open on `/settings/appearance`, and that link has `aria-current="page"`.
- The Appearance link has `href` `/settings/appearance`. For an admin, Notifications has `/settings/notifications`, and SSH access has `/ssh` until Task 3.
- Sidebar collapsed to icons: a click on Settings goes to `/settings/appearance`.

In `NotificationsPage.test.ts`:
- Admin with push: the switch "Notify this device" shows.
- Admin without push: text `This browser cannot receive notifications.`
- `canAdmin: false`: text `Only an admin can turn on notifications.`, and `fetch` has no call.

In `SshPage.test.ts`: replace the two tests of the notify switch with one that asserts the page has no "Notify this device".

- [ ] **Step 2: Run** `bun run --cwd web test`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement**
- Menus: `Collapsible` with `Sidebar.MenuSub` in the sidebar, `Collapsible` in the sheet. The open state follows "a child is active" and the user can change it.
- The pending badge stays on the SSH access link in this task. It also shows on the closed Settings button.
- `NotifySwitch` text: `Get a notification on this device when a node asks for SSH or sudo access.` It shows the "cannot receive" text when `model.supported` is false.
- The view headings are `Appearance` and `Notifications`.
- Remove both uses of `NotifySwitch` from `SshPage.svelte`.

- [ ] **Step 4: Run** `bun run --cwd web test` and `bun run --cwd web check`. Expected: PASS.

- [ ] **Step 5: Hand check the built app**

This is the first nested route. Run `bun run build`, then run it with the local config
(`docs/configuration.md#run-from-a-checkout`). Open `/settings/appearance` directly and reload.
Expected: the styled app, on the Appearance view. (`paths.relative` is `false` and `server/src/web/static.ts` serves
`index.html` for unknown paths.)

- [ ] **Step 6: Commit** `feat(web): a Settings group with Appearance and Notifications views`

### Task 2: Access requests view

**Files:**
- Create: `web/src/lib/features/access/AccessPage.svelte`, `page.svelte.ts`, `index.ts`, `AccessPageHarness.svelte`, `AccessPage.test.ts`, `web/src/routes/access/+page.svelte`
- Modify: `web/src/lib/features/ssh/index.ts` (also export `GrantList`, `ApproveSheet`), `SshPage.svelte`, `page.svelte.ts`, `sections.svelte.ts`, `web/src/lib/shell/nav.ts`, `pending.svelte.ts`, `AppSidebar.svelte`, `MenuSheet.svelte`
- Test: `SshPage.test.ts`, `page.test.ts`, `sections.test.ts`, `nav.test.ts`, `MenuSheet.test.ts`, `AppSidebar.test.ts`

**Interfaces:**
- Consumes: the `nav.ts` types of Task 1.
- Produces: `ACCESS_HREF = resolve("/access")` in `nav.ts`, in place of `SSH_HREF`. `AccessPage` with prop `canAdmin: boolean`.
- Produces: `pendingGrants(isAdmin)` counts pending grants plus sudo requests.

- [ ] **Step 1: Write the failing tests**
- `nav.test.ts`: for an admin, `Access requests` (`/access`) comes after `Updates` and before `Settings`. A non-admin does not have it.
- Menu tests: SSH access and the closed Settings button have no badge.
- Menu tests: 1 pending grant and 1 sudo request give a badge `2 pending requests` on Access requests. With `setUp: false` and 1 sudo request, the badge is `1`.
- `AccessPage.test.ts`:
  - Admin: the Sudo requests card and the grant list show, with no accordion.
  - Non-admin: no call to the sudo route.
  - Approve on a pending grant opens the approval sheet.
  - A failed status refetch keeps an open approval sheet (copy this test from `SshPage.test.ts` and keep the original, because the SSH page still opens the sheet).
  - `setUp: false`: the sudo card shows, with a link "Set up SSH access" to `/ssh`.
- `SshPage.test.ts`: the page has no "Access requests" section and no Sudo requests card.

- [ ] **Step 2: Run** `bun run --cwd web test`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement**
- The badge reads `sudoRequestsQuery()` with `enabled: isAdmin()` and `refetchInterval: SUDO_PAGE_POLL_MS`, without a `setUp` condition. This replaces the 15 second poll of the SSH page model.
- `AccessPage`: heading `Access requests`, `SudoRequestList` (admin), then a heading `SSH requests` and `GrantList` when set up. The approval sheet stays outside the status branches, as in `SshPage.svelte`.
- Remove from the SSH page: the requests section, the sudo query, `pendingRequests` and the `requests` section name. Keep the grants query, because a target link needs `waitingMaintenance`.

- [ ] **Step 4: Run** `bun run --cwd web test` and `bun run --cwd web check`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): an Access requests view for SSH and sudo requests`

### Task 3: SSH access moves to /settings/ssh, and all links follow

**Files:**
- Move: `web/src/routes/ssh/+page.svelte` to `web/src/routes/settings/ssh/+page.svelte`
- Modify: `web/src/lib/shell/nav.ts`, `web/src/lib/features/ssh/SshPage.svelte`, `sections.svelte.ts`, `TargetList.svelte`, `web/src/lib/features/access/AccessPage.svelte`, `web/src/service-worker.ts`, `web/src/lib/features/push/worker.ts`, `server/src/ssh/hub/notify.ts`, `cli/src/sshtarget.ts`
- Test: `sections.test.ts`, `SshPage.test.ts`, `TargetList.test.ts`, `worker.test.ts`, `server/test/ssh/hub/notify.test.ts`, `server/test/push/PushService.test.ts`, `cli/test/sshtarget.test.ts`, `sshtargetupdate.test.ts`, `sshtargetprovisioner.test.ts`

**Interfaces:**
- Produces: `SECTIONS = ["targets", "nodes"]`, `DEFAULT_OPEN = ["targets"]`.

- [ ] **Step 1: Change the tests first**
- Web links: `/settings/ssh?target=box`. Push default and `safeUrl` fallback: `/access`.
- Hub notifications: `url: "/access"`. CLI output: `<hub>/settings/ssh?target=nas`.
- `sections.test.ts`: a saved `["requests","nodes","settings"]` loads as `["nodes"]`.
- `SshPage.test.ts`: the unlock method, `Check my passkey` and the Recover button show without a tap, above the Targets and Nodes sections. No "Settings" section.

- [ ] **Step 2: Run** `bun run test`. Expected: the changed tests FAIL.

- [ ] **Step 3: Implement**
- Change each link to the new address. The route's `onclose` goes to `/settings/ssh`.
- The "Set up SSH access" link of `AccessPage` goes to `/settings/ssh`.
- `service-worker.ts` body: `Open Access requests to answer.`
- Flatten the old Settings section to the top of the page.
- Update the comments that name `/ssh`.

- [ ] **Step 4: Run** `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Expected: PASS.

- [ ] **Step 5: Search for old links**

Run: `grep -rnE "[\"'\`}]/(ssh|appearance)([\"'\`?]|$)" web/src cli/src server/src/ssh/hub`
Expected: no output. API paths in `web/src/lib/features/ssh/api.ts` are the exception.

- [ ] **Step 6: Hand check the built app**

Build and run as in Task 1. Open `/settings/ssh?target=x` directly and reload.
Expected: the SSH access view, with the address unchanged.

- [ ] **Step 7: Commit** `feat(web): move SSH access to /settings/ssh and remove the old addresses`

### Task 4: Documentation

**Files:** Modify `docs/web-ui.md`, `docs/ssh-delegation.md`, `docs/security.md`, `server/src/ssh/node/skill.ts` (and its test, if one asserts the text)

- [ ] **Step 1:** Update the text to the new names. Requests are on "Access requests". Targets, Nodes and recovery are on "Settings, SSH access". "Notify this device" is on "Settings, Notifications". The link form is `/settings/ssh?target=<id>`.
In the skill text, "waiting on the SSH access page" becomes "waiting on the Access requests page".

- [ ] **Step 2: Run** `grep -rnE "SSH access page|/ssh\?target|Settings section" docs/*.md server/src cli/src`. Expected: no old page name or link remains. Then run `bun run test`.
- [ ] **Step 3: Commit** `docs: the Settings views and Access requests`
