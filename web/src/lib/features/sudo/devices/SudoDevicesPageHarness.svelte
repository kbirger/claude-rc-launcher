<script lang="ts">
  // Test helper: the page needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import SudoDevicesPage from "./SudoDevicesPage.svelte";

  let { client, canAdmin }: { client: QueryClient; canAdmin: boolean } = $props();
</script>

<QueryClientProvider {client}>
  <SudoDevicesPage {canAdmin} />
</QueryClientProvider>
