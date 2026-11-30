<script lang="ts">
  // The content of a sheet. Below 640px it is a bottom sheet. From 640px it is a panel on the right side.
  import type { ComponentProps, Snippet } from "svelte";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import { cn } from "#lib/utils.js";
  import { mediaQuery } from "#lib/shared/media.svelte.js";

  type Props = Omit<ComponentProps<typeof Sheet.Content>, "side" | "children"> & { children: Snippet };

  let { class: className, children, ...rest }: Props = $props();

  const wide = mediaQuery("min-width: 640px");

  const bottomClass =
    "mx-auto max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border-x pb-[calc(1rem+env(safe-area-inset-bottom))]";
  const rightClass = "w-full max-w-md overflow-y-auto pb-4 data-[side=right]:w-full data-[side=right]:sm:max-w-md";
</script>

<Sheet.Content
  {...rest}
  side={wide.current ? "right" : "bottom"}
  class={cn(wide.current ? rightClass : bottomClass, className)}
>
  {@render children()}
</Sheet.Content>
