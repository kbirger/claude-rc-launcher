<script lang="ts">
  import * as Card from "#lib/components/ui/card/index.js";
  import { Skeleton } from "#lib/components/ui/skeleton/index.js";
  import CardGrid from "./CardGrid.svelte";
  import { bar } from "./skeleton";

  // The placeholder of a card list that waits for its first answer. It has the frame of an EntityCard (the same Card, padding and grid),
  // so the size and the column count match the real cards. `label` is what a screen reader hears.
  let { label, count = 6 }: { label: string; count?: number } = $props();
</script>

<div role="status" aria-busy="true">
  <span class="sr-only">{label}</span>
  <CardGrid aria-hidden="true">
    {#each { length: count } as _, index (index)}
      <li class="min-w-0">
        <Card.Root size="sm" data-slot="card-skeleton" class="h-full gap-2 *:px-4">
          <Card.Content class="flex flex-1 flex-col gap-1.5">
            <div class="flex min-h-7 items-center justify-between gap-2">
              <Skeleton class="{bar} h-5 w-2/5" />
              <Skeleton class="{bar} size-3 rounded-full" />
            </div>
            <Skeleton class="{bar} h-3.5 w-4/5" />
            <Skeleton class="{bar} h-3.5 w-3/5" />
            <div class="-mx-2 mt-auto flex h-12 items-center gap-2 px-2 pt-1">
              <Skeleton class="{bar} h-8 w-20" />
              <Skeleton class="{bar} h-8 w-24" />
              <Skeleton class="{bar} ml-auto size-8" />
            </div>
          </Card.Content>
        </Card.Root>
      </li>
    {/each}
  </CardGrid>
</div>
