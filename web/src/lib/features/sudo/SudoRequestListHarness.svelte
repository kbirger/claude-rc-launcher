<script lang="ts">
  // Test helper: the sudo list needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import SudoRequestList from "./SudoRequestList.svelte";

  let { client }: { client: QueryClient } = $props();
</script>

<QueryClientProvider {client}>
  <SudoRequestList />
</QueryClientProvider>
