# Settings page and Access requests page

Status: draft. The owner did not approve this design yet.

## Source

The session "sudo dev" (2026-12-02) produced this layout. The owner asked for it in these words:

> we should factor out a separate view Settings with an expandable portion for SSH Access. That can contain the ssh
> settings (targets, nodes), Notifications section, and the existing Appearance. Then we can have an Access requests
> section for ssh and sudo

The sketch below was the answer in that session. The work was left for a separate pull request after #60.

## Intent

The page at `/ssh` has the label "SSH access", but it also holds sudo requests, notifications, targets and nodes.
The change separates the requests that wait for the owner from the settings.

## Sketch

```
Sidebar                          Pages
Sessions                         /access    Access requests (admin)
Instances                                   - Sudo requests (Open, Deny)
Nodes                                       - SSH requests (approve, deny)
Updates                                     - Active SSH grants
Access requests      [3]         /settings  one page, sections you open:
Settings                                    - Appearance (theme, as today)
  Appearance                                - Notifications (this device)
  Notifications                             - SSH access (admin): unlock method,
  SSH access                                  targets, SSH settings per node,
                                              recovery
```

- The badge moves to "Access requests". It counts pending SSH and sudo requests together.
- The entries under Settings expand and collapse (`Sidebar.MenuSub` with `Collapsible`). Each one opens its section
  of the one Settings page. The menu sheet below 1024px does the same with `Collapsible`.
- The "Notify this device" switch moves to Notifications. It covers both kinds of request.
- `/ssh` and `/appearance` redirect to the new addresses. Links in earlier push notifications and links to a target
  continue to work.

## Approaches

Not picked yet.

1. One `/settings` page with sections that open (the sketch).
2. One route for each part: `/settings/appearance`, `/settings/notifications`, `/settings/ssh`.

## Code that the change touches

- `web/src/lib/shell/nav.ts`, `AppSidebar.svelte`, `MenuSheet.svelte`: entries, sub-entries, badge.
- `web/src/lib/features/ssh/SshPage.svelte`, `page.svelte.ts`, `sections.svelte.ts`: the page splits in two. The
  setup form, the key recovery alert and the sheets need a place.
- `web/src/routes/ssh/`, `web/src/routes/appearance/`: new routes and redirects.
- `web/src/service-worker.ts`, `web/src/lib/features/push/worker.ts`: the default address of a notification is `/ssh`.
- `web/src/lib/features/ssh/TargetList.svelte`: links to `/ssh?target=<id>`.
- The CLI prints links of the form `/ssh?target=<id>`.
- `docs/web-ui.md`.
