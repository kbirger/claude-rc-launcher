# Settings page and Access requests page

Status: waiting for the approval of the owner.

## Source

The session "sudo dev" (2026-12-02) produced this layout. The owner asked for it in these words:

> we should factor out a separate view Settings with an expandable portion for SSH Access. That can contain the ssh
> settings (targets, nodes), Notifications section, and the existing Appearance. Then we can have an Access requests
> section for ssh and sudo

The sketch below was the answer in that session. The work was left for a separate pull request after #60.

## Intent

The page at `/ssh` has the label "SSH access", but it also holds sudo requests, notifications, targets and nodes.
The change separates the requests that wait for the owner from the settings.

## Design

The owner decided: a Settings group in the menu with three links to three distinct views.

```
Menu                             Views
Sessions                         /access                  Access requests (admin)
Instances                        /settings/appearance     Appearance
Nodes                            /settings/notifications  Notifications (admin)
Updates                          /settings/ssh            SSH access (admin)
Access requests      [3]
Settings
  Appearance
  Notifications
  SSH access
```

### Decisions of the author

The owner can change each of these.

- Menu: the Settings group expands and collapses, in the sidebar and in the menu sheet below 1024px. It is open when
  the current view is in the group. In the narrow (icon only) sidebar, Settings opens Appearance.
- Badge: on "Access requests". It counts pending SSH and sudo requests together.
- Roles: the admin rules do not change. A user who is not an admin sees Settings with Appearance only.
- Access requests: sudo requests, SSH requests and active SSH grants, with no accordion. Approval opens here. If SSH
  access is not set up, the view still shows sudo requests and links to the SSH access view.
- Appearance: the theme picker, as today.
- Notifications: the "Notify this device" switch. Its text names SSH and sudo requests.
- SSH access: setup form, unlock method, key recovery, passkey check, Targets and Nodes. Targets and Nodes stay as
  sections that open. A target with a waiting request still opens its approval here.
- `/ssh?target=<id>` (also with `&provisioner=1`) redirects to `/settings/ssh` and keeps the parameters. Older
  command-line clients print this form.
- `/ssh` without parameters redirects to `/access`. Earlier notifications use it.
- `/appearance` redirects to `/settings/appearance`. `/settings` redirects to `/settings/appearance`.
- New links use the new addresses: the hub notifications (`server/src/ssh/hub/notify.ts`), the service worker
  default and the command-line client.

## Goals and limits

- Goal: requests that wait for the owner are separate from settings.
- Not in this change: new settings, a test notification, changes to the approval steps or to the server API routes.
- Failure: an old link or notification opens the wrong view or loses its target.

## Approaches

1. One `/settings` page with sections that open. All settings are in one place, but SSH access becomes sections
   inside a section.
2. One view for each entry. Links are ordinary and the SSH page layout moves with few changes. A change between
   settings on a phone needs the menu.

The owner picked 2, with no extra tabs.

## Left to the builder

Component structure, how the page model splits, and the saved open state of the sections.

## Code that the change touches

- `web/src/lib/shell/nav.ts`, `AppSidebar.svelte`, `MenuSheet.svelte`: entries, sub-entries, badge.
- `web/src/lib/features/ssh/SshPage.svelte`, `page.svelte.ts`, `sections.svelte.ts`: the page splits in two. The
  setup form, the key recovery alert and the sheets need a place.
- `web/src/routes/ssh/`, `web/src/routes/appearance/`: new routes and redirects.
- `server/src/ssh/hub/notify.ts`: three notifications link to `/ssh`.
- `web/src/service-worker.ts`, `web/src/lib/features/push/worker.ts`: the default address of a notification is `/ssh`.
- `web/src/lib/features/ssh/TargetList.svelte`: links to `/ssh?target=<id>`.
- The CLI prints links of the form `/ssh?target=<id>`.
- `docs/web-ui.md`.
