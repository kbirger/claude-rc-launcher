<script lang="ts" module>
  import type { Component } from "svelte";
  import type { SvelteHTMLElements } from "svelte/elements";

  // The class of a strip button label: only the icon shows in a narrow strip, and the text stays as the accessible name. The strip is the @container/strip.
  // 18rem: the names of Sessions and Permissions with Pause and More need about 278px. Logs and Restart sit in the More menu
  // of an instance, so the names fit in a card of a grid with four columns and on a phone.
  export const stripLabel = "sr-only @min-[18rem]/strip:not-sr-only";

  export type OverflowItem = {
    label: string;
    icon?: Component<SvelteHTMLElements["svg"]>;
    onselect: () => void;
    destructive?: boolean;
    disabled?: boolean;
    /** The name for a screen reader, when it must say more than `label` (for example that it opens a new tab). The visible text stays `label`. */
    ariaLabel?: string;
  };
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import DotsVertical from "~icons/tabler/dots-vertical";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { cn } from "#lib/utils.js";

  // The common card of the list screens. The header has the title (left) and the status (right). Under it come the subtitle, the content, the action strip, and the footer.
  // With `href`, the title is a link whose ::after covers the whole card, so a click anywhere outside the strip's buttons opens it. With href, controls belong only in the strip: the overlay covers titleAside, subtitle, children and footer. titleEditor replaces the linked title. The card is not one link, because a button inside a link is invalid.
  // The strip sits above the overlay (z-10), and the status lets clicks through (pointer-events-none). `actions` sits on the left of the strip. `actionsEnd` and the overflow menu sit on the right.
  let {
    title,
    titleText,
    href,
    titleAside,
    titleEditor,
    subtitle,
    status,
    children,
    footer,
    actions,
    actionsEnd,
    overflow = [],
    overflowLabel = "More actions",
    selected = false,
    pending = false,
    class: className,
    size = "sm",
  }: {
    title: Snippet;
    titleText?: string;
    href?: string;
    titleAside?: Snippet;
    titleEditor?: Snippet;
    subtitle?: Snippet;
    status?: Snippet;
    children?: Snippet;
    footer?: Snippet;
    actions?: Snippet;
    actionsEnd?: Snippet;
    overflow?: OverflowItem[];
    overflowLabel?: string;
    selected?: boolean;
    pending?: "starting" | string | false;
    class?: string;
    size?: "default" | "sm";
  } = $props();

  const hasStrip = $derived(!!actions || !!actionsEnd || overflow.length > 0);
</script>

<!-- With selected and pending="starting" together, the dashed muted border wins over the primary ring. -->
<Card.Root
  {size}
  data-slot="entity-card"
  class={cn(
    "h-full gap-2 *:px-4",
    selected && "ring-2 ring-primary",
    href && "relative",
    pending && "opacity-60",
    pending === "starting" && "ring-0 border border-dashed border-muted-foreground/50",
    className,
  )}
>
  <Card.Content class="flex flex-1 flex-col gap-1.5">
    <div class="flex items-start justify-between gap-2">
      <!-- titleEditor replaces the heading (a rename form). titleAside sits next to it, outside the heading (a role pill). -->
      <div class="flex min-h-7 min-w-0 flex-1 items-center gap-2">
        {#if titleEditor}
          <div class="min-w-0 flex-1">{@render titleEditor()}</div>
        {:else}
          <h3 class="font-heading min-w-0 truncate text-base leading-tight font-semibold" title={titleText}>
            {#if href}
              <!-- eslint-disable svelte/no-navigation-without-resolve -- the caller passes an address that is already resolved -->
              <a
                {href}
                class="no-underline outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-inset focus-visible:after:ring-ring/50"
              >
                {@render title()}
              </a>
              <!-- eslint-enable svelte/no-navigation-without-resolve -->
            {:else}
              {@render title()}
            {/if}
          </h3>
        {/if}
        {#if titleAside}<span class="flex flex-none items-center">{@render titleAside()}</span>{/if}
      </div>
      {#if status}<div class={cn("flex min-h-7 flex-none items-center", href && "pointer-events-none")}>
          {@render status()}
        </div>{/if}
    </div>
    {#if subtitle}<div class="text-xs text-muted-foreground [overflow-wrap:anywhere]">{@render subtitle()}</div>{/if}
    {#if children}<div class="flex flex-wrap items-center gap-1.5">{@render children()}</div>{/if}
    {#if hasStrip}
      <!-- h-12 with pt-1: 44px for the buttons (app.css gives a button a 44px touch height) under a 4px gap, so the strip never grows or wraps. -->
      <!-- mt-auto: in a grid row of cards with different heights, the strip sits at the bottom edge of the card. -->
      <!-- -mx-2 cancels the ghost buttons' inner padding, so the first and last buttons line up with the text edges. -->
      <!-- With href the strip is above the link's overlay but lets clicks through (pointer-events-none), so its empty part opens the link. Its groups and its disabled buttons take pointer events again, so a tap on a button never opens the link. -->
      <div
        data-slot="entity-card-actions"
        class={cn(
          "@container/strip -mx-2 mt-auto flex h-12 flex-nowrap items-center gap-1 pt-1",
          href && "pointer-events-none relative z-10 *:pointer-events-auto [&_button:disabled]:pointer-events-auto",
        )}
      >
        {#if actions}<div class="flex min-w-0 flex-nowrap items-center gap-1">{@render actions()}</div>{/if}
        <div class="ml-auto flex flex-none items-center gap-1">
          {#if actionsEnd}{@render actionsEnd()}{/if}
          {#if overflow.length > 0}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                {#snippet child({ props })}
                  <Button {...props} variant="ghost" size="icon" aria-label={overflowLabel} title={overflowLabel}>
                    <DotsVertical aria-hidden="true" />
                  </Button>
                {/snippet}
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="end" class="w-auto min-w-40">
                {#each overflow as action, index (index)}
                  <DropdownMenu.Item
                    class="min-h-11"
                    variant={action.destructive ? "destructive" : "default"}
                    disabled={action.disabled}
                    aria-label={action.ariaLabel}
                    onSelect={action.onselect}
                  >
                    {#if action.icon}{@const Icon = action.icon}<Icon aria-hidden="true" />{/if}
                    {action.label}
                  </DropdownMenu.Item>
                {/each}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          {/if}
        </div>
      </div>
    {/if}
    {#if footer}{@render footer()}{/if}
  </Card.Content>
</Card.Root>
