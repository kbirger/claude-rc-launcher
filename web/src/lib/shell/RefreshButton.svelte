<script lang="ts">
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.js";
  import IconRefresh from "~icons/tabler/refresh";
  import { refreshWithMinimum } from "./refresh";

  const client = useQueryClient();
  let busy = $state(false);

  // The same refresh as pull to refresh. A click while a refresh runs does nothing.
  async function refresh() {
    if (busy) return;
    busy = true;

    try {
      await refreshWithMinimum(client);
    } finally {
      busy = false;
    }
  }
</script>

<Button
  variant="ghost"
  size="icon-touch"
  class="ml-auto"
  aria-label="Refresh"
  title="Refresh"
  disabled={busy}
  onclick={refresh}
>
  <IconRefresh
    width={20}
    height={20}
    aria-hidden="true"
    class={busy ? "animate-spin motion-reduce:animate-none" : undefined}
  />
</Button>
