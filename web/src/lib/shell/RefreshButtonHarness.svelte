<script lang="ts">
  // Test helper: the button reads the query client from its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import RefreshButton from "./RefreshButton.svelte";

  let { client }: { client: QueryClient } = $props();
</script>

<QueryClientProvider {client}>
  <RefreshButton />
</QueryClientProvider>
