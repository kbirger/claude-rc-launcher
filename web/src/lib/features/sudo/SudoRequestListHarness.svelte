<script lang="ts">
  // Test helper: the sudo list needs a query client in its context. The refresh bar of the app shell listens to the
  // whole query cache, as in the app, so a query that the list adds at the wrong moment fails here too.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import RefreshBar from "#lib/shell/RefreshBar.svelte";
  import SudoRequestList from "./SudoRequestList.svelte";

  let { client }: { client: QueryClient } = $props();
</script>

<QueryClientProvider {client}>
  <RefreshBar />
  <SudoRequestList />
</QueryClientProvider>
