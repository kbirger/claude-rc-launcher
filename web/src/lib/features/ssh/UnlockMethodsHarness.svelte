<script lang="ts">
  // Test helper: the card needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import type { SshStatus } from "./api";
  import UnlockMethods from "./UnlockMethods.svelte";

  let { client, status }: { client: QueryClient; status: SshStatus } = $props();
</script>

<QueryClientProvider {client}>
  <UnlockMethods {status} />
</QueryClientProvider>
