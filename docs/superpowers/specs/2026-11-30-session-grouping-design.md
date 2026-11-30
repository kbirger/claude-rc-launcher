# Session list groups and instance filter

## Intent

The owner has many sessions on several nodes. Two things are hard with the flat list: to find the sessions of one project, and to see what runs where. The Sessions list gets groups by node and instance, and an Instances filter next to the Nodes filter.

The owner approved a mockup on 2026-11-30 (`docs/superpowers/screenshots/2026-11-30-session-grouping/` in the main checkout, not committed). One correction: the instance heading on a phone had an odd border. The line under the heading must not curve at its ends.

## Goals

- Group the sessions by node, then by instance.
- Show the running count and the total of each instance in its heading.
- Let the user collapse an instance group.
- Filter the list by one or more instances.

## Non-goals

- No server or API change. The hub list already sends the node and the instance of each row.
- No change to the list of one instance (an address with `host` and `instance`). It keeps its heading and has no groups and no Instances filter.
- No group order by activity.

## Approaches

1. Fixed order (chosen by the owner). Nodes in the order of the host list, which is the order of the Nodes menu. Instances by name. A project stays in the same place.
2. Groups with running sessions first. Rejected: projects move when sessions start and stop.

## Design

- A pure module `web/src/lib/features/sessions/sessiongroups.ts` makes the groups from the sorted rows. Node order: the index in `hosts`. A node that is not in `hosts` goes last, by name. Instance order: by name, then by id. The rows in a group keep the order of `sortSessions`. Each instance group has `running`: the count of rows where `sessionState(row).live` is true.
- Node heading: small uppercase text with a server icon. It shows only when the list has more than one node in `hosts`. It does not collapse.
- Instance heading: a button with a chevron, the name, "N running" in green when N is more than 0, and the total in a badge. It has `aria-expanded` and `aria-controls`. The line under it is on a wrapper element, so that it stays straight.
- Cards inside a group get `where={false}`, because the headings name the node and the instance.
- Collapsed groups: a list of `host|instance` keys. The list is saved in `sessionStorage` under `claude-rc-session-groups`, the same storage as the node filter. (The chat said local storage. The node filter uses `sessionStorage`, so this uses it too.)
- Instance filter: a new `InstanceFilter.svelte` in the sessions feature, built like `NodeFilter`: one outline button "Instances: all", "Instances: <name>" or "Instances: N of M", and a dropdown menu. The menu has "All instances", then one labeled section per node, with a checkbox per instance. The options are the instances that have sessions within the node filter. The selection is a list of `host|instance` keys, empty for all, saved in `sessionStorage` under `claude-rc-instances`. Keys that are not options are ignored.
- The Instances button shows when the list is not for one instance and the options have more than one instance.
- The count line says "X of Y sessions" when the instance filter or the text filter narrows the list. Y is the count after the node filter.
- Layout of the filter bar: the Nodes and Instances buttons share the first row. On a narrow screen (below the `sm` breakpoint) and in the pane, the text filter goes to its own row. On wider screens all three share one row.
- The narrow pane (the list beside an open session, from 1280px) uses the same groups and filters.
- The logic for the filter keys and the storage goes in a small module (`instancefilter.ts`), not in the components.

## Left to the builder

- Exact Tailwind classes, within the look of the mockup.
- Test split between the pure modules and the component tests.
