<script lang="ts">
  import ArrowsSort from "~icons/tabler/arrows-sort";
  import { buttonVariants } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { isDefaultSort, type ListOptions, type SortKey } from "./listoptions";

  // The sort order of the Sessions list and the switch for the grouping by node and instance. A dot on the button shows
  // that the order or the grouping is not the default.
  let {
    options,
    onsort,
    ongroup,
  }: { options: ListOptions; onsort: (sort: SortKey) => void; ongroup: (grouped: boolean) => void } = $props();
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger
    class={buttonVariants({ variant: "outline", size: "icon-touch" }) + " relative"}
    aria-label="Sort sessions"
  >
    <ArrowsSort width={18} height={18} aria-hidden="true" />
    {#if !isDefaultSort(options)}
      <span data-active class="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary" aria-hidden="true"></span>
    {/if}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" collisionPadding={8} class="min-w-56">
    <DropdownMenu.RadioGroup value={options.sort} onValueChange={(value) => onsort(value as SortKey)}>
      <DropdownMenu.RadioItem class="min-h-11" value="recent">Recent activity</DropdownMenu.RadioItem>
      <DropdownMenu.RadioItem class="min-h-11" value="memory">Memory, highest first</DropdownMenu.RadioItem>
    </DropdownMenu.RadioGroup>
    <DropdownMenu.Separator />
    <DropdownMenu.CheckboxItem class="min-h-11" checked={options.grouped} onCheckedChange={ongroup}>
      Group by node and instance
    </DropdownMenu.CheckboxItem>
  </DropdownMenu.Content>
</DropdownMenu.Root>
