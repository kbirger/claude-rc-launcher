<script lang="ts">
  import { Skeleton } from "#lib/components/ui/skeleton/index.js";
  import { bar } from "./skeleton";

  // The placeholder of a few lines of text (a file, logs, release notes, a short detail area) that wait for their first answer.
  // The widths cycle through a fixed set, so the lines look like text. `label` is what a screen reader hears.
  let { label, count = 4 }: { label: string; count?: number } = $props();
  const widths = ["w-full", "w-11/12", "w-4/5", "w-2/3", "w-5/6"];
</script>

<div role="status" aria-busy="true" class="grid min-w-0 gap-2">
  <span class="sr-only">{label}</span>
  <div aria-hidden="true" class="grid min-w-0 gap-2">
    {#each { length: count } as _, index (index)}
      <Skeleton data-line class="{bar} h-4 {widths[index % widths.length]}" />
    {/each}
  </div>
</div>
