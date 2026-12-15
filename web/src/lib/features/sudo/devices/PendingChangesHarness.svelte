<script lang="ts">
  // Test helper: the block needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import PendingChanges from "./PendingChanges.svelte";

  let { client }: { client: QueryClient } = $props();
</script>

<QueryClientProvider {client}>
  <PendingChanges />
</QueryClientProvider>
