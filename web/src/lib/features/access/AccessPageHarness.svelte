<script lang="ts">
  // Test helper: the page needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import AccessPage from "./AccessPage.svelte";

  let { client, canAdmin }: { client: QueryClient; canAdmin: boolean } = $props();
</script>

<QueryClientProvider {client}>
  <AccessPage {canAdmin} />
</QueryClientProvider>
