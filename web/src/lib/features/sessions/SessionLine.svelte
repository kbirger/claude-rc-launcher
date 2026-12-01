<script lang="ts">
  import type { Component } from "svelte";
  import type { SvelteHTMLElements } from "svelte/elements";
  import * as Popover from "#lib/components/ui/popover";

  // One detail line of a session card: an icon and a name on one line, cut with an ellipsis. A tap or a click opens a popover
  // with the whole name. The trigger sits above the card link (relative z-10), so a tap on it does not open the session.
  // `mark` sets the data attribute that tests and styles look for. `label` is the word for a screen reader, because the icon is hidden.
  let {
    icon: Icon,
    label,
    text,
    mark,
  }: {
    icon: Component<SvelteHTMLElements["svg"]>;
    label: string;
    text: string;
    mark: "branch" | "worktree";
  } = $props();
</script>

<Popover.Root>
  <Popover.Trigger
    {...{ [`data-session-${mark}`]: "" }}
    aria-label={`${label}: ${text}`}
    class="relative z-10 inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  >
    <Icon width={14} height={14} class="flex-none" aria-hidden="true" />
    <span class="min-w-0 truncate" title={text}>{text}</span>
  </Popover.Trigger>
  <Popover.Content align="start" class="w-auto max-w-[min(20rem,calc(100vw-2rem))] gap-1">
    <span class="text-xs text-muted-foreground">{label}</span>
    <span class="font-mono text-xs [overflow-wrap:anywhere]">{text}</span>
  </Popover.Content>
</Popover.Root>
