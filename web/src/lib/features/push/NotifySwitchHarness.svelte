<script lang="ts">
  // Test helper: the switch needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import NotifySwitch from "./NotifySwitch.svelte";

  let { client, canAdmin }: { client: QueryClient; canAdmin: boolean } = $props();
</script>

<QueryClientProvider {client}>
  <NotifySwitch {canAdmin} />
</QueryClientProvider>
