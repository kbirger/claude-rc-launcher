# Sessions list: filter and sort

Size: a small change. This is the short design.

## Intent

The Sessions list can get long. The owner wants to narrow it by session state and type, and to order it by recent activity or by memory.

## Goals

- A filter button with a fly-out menu. It has a Status part and a Type part.
- A sort button with a menu. It has the sort order and a switch for grouping by node and instance.
- Both buttons sit to the right of the Nodes and Instances menus. Those two buttons become narrower to make room.

## Non-goals

- No server change. The list already has the state, the origin, the memory and the last activity of each session.
- No change to the text filter.

## Decisions

- Filter, Status part: Busy, Idle and Offline. These are the states that the dot on a card shows.
- Filter, Type part: Remote control, and the origins that the cards show (server, background, terminal, script). Inside a part, a session matches if it fits any checked choice. Between the parts, a session must fit both.
- Sort order: "Recent activity" (default) and "Memory, highest first". A session with no memory number (an offline one) goes last.
- Grouping switch: "Group by node and instance", on by default. When it is on, the list looks as it does today. When it is off, the list is one flat grid, and the sort order applies to all rows.
- Running sessions first (my call): only the default sort with grouping on keeps running sessions above offline ones, as today. In every other case the order is pure, so that the sort is honored fully.
- When grouping is off, each card shows the node and instance name. `SessionCard` already has a `where` prop for this. The list sets it to true.
- The icon buttons show a dot when a filter is active or the sort is not the default. The choices are saved per tab, like the Nodes and Instances choices.
- The Nodes and Instances buttons get narrower (my call). With no choice they show only "Nodes" or "Instances". With a choice they show "Nodes: name" or "Nodes: 2 of 5", cut off with an ellipsis when the room is short.
- The count line ("3 of 12 sessions") counts the filter as narrowing.
- The rules for filtering and sorting go in a plain module with unit tests, not in the component.

## Approaches considered

1. Two icon buttons with menus, next to the existing menus (chosen). It matches the existing pattern, and it takes little room.
2. One combined "View" button for filter, sort and grouping. It saves one button but mixes two kinds of choice.
3. Chips under the bar. They show state at a glance, but they take a row on a phone.

## Left to the builder

Exact icons, menu labels, the storage keys, and the test layout.
