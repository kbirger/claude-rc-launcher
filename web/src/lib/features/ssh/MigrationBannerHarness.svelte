<script lang="ts">
  // Test helper: the banner needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import type { SshStatus } from "./api";
  import MigrationBanner from "./MigrationBanner.svelte";

  let { client, status }: { client: QueryClient; status: SshStatus } = $props();
</script>

<QueryClientProvider {client}>
  <MigrationBanner {status} />
</QueryClientProvider>
