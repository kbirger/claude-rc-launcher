<script lang="ts">
  import type { Component } from "svelte";
  import type { SvelteHTMLElements } from "svelte/elements";
  import * as Popover from "#lib/components/ui/popover";

  // One detail of a session card: a name on one line, cut with an ellipsis, with an optional icon. A tap or a click opens a
  // popover with the whole value: `full`, or `text` without one. The trigger sits above the card link (relative z-10), so a
  // tap on it does not open the session. `mark` sets the data attribute that tests and styles look for. `label` is the word
  // for a screen reader, because the icon is hidden.
  let {
    icon: Icon,
    label,
    text,
    full = text,
    mark,
  }: {
    icon?: Component<SvelteHTMLElements["svg"]>;
    label: string;
    text: string;
    full?: string;
    mark: "branch" | "worktree" | "time";
  } = $props();
</script>

<Popover.Root>
  <Popover.Trigger
    {...{ [`data-session-${mark}`]: "" }}
    aria-label={`${label}: ${text}`}
    class="relative z-10 inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  >
    {#if Icon}<Icon width={14} height={14} class="flex-none" aria-hidden="true" />{/if}
    <span class="min-w-0 truncate" title={full}>{text}</span>
  </Popover.Trigger>
  <Popover.Content align="start" class="w-auto max-w-[min(20rem,calc(100vw-2rem))] gap-1">
    <span class="text-xs text-muted-foreground">{label}</span>
    <span class="font-mono text-xs [overflow-wrap:anywhere]">{full}</span>
  </Popover.Content>
</Popover.Root>
