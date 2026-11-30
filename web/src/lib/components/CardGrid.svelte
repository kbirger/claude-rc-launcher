<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { cn } from "#lib/utils.js";

  // A list of cards. The columns follow the width of the list (a container query), not the window, so the same grid also
  // works in a narrow panel: 1 column below 40rem, 2 from 40rem, 3 from 64rem, 4 from 90rem. The callers give the <li> items.
  let { children, class: className, ...rest }: { children: Snippet } & HTMLAttributes<HTMLUListElement> = $props();
</script>

<div class="@container/cards min-w-0">
  <ul
    data-slot="card-grid"
    {...rest}
    class={cn(
      "grid grid-cols-[minmax(0,1fr)] gap-3 @min-[40rem]/cards:grid-cols-2 @min-[64rem]/cards:grid-cols-3 @min-[90rem]/cards:grid-cols-4",
      className,
    )}
  >
    {@render children()}
  </ul>
</div>
