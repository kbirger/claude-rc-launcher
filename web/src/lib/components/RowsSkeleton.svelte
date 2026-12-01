<script lang="ts">
  import { Skeleton } from "#lib/components/ui/skeleton/index.js";
  import { bar } from "./skeleton";

  // The placeholder of a stack of rows (a list of targets, requests, rules, files) that waits for its first answer.
  // `label` is what a screen reader hears.
  let { label, count = 3 }: { label: string; count?: number } = $props();
</script>

<div role="status" aria-busy="true">
  <span class="sr-only">{label}</span>
  <ul aria-hidden="true" class="grid min-w-0 gap-2">
    {#each { length: count } as _, index (index)}
      <li data-slot="rows-skeleton-row" class="grid min-h-11 min-w-0 gap-1.5 rounded-lg border bg-card px-3 py-2.5">
        <Skeleton class="{bar} h-4 w-1/3" />
        <Skeleton class="{bar} h-3.5 w-3/4" />
      </li>
    {/each}
  </ul>
</div>
