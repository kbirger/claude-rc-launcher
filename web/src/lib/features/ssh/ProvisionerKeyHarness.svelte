<script lang="ts">
  // Test helper: the card needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import ProvisionerKey from "./ProvisionerKey.svelte";

  let { client, targetId, onclose }: { client: QueryClient; targetId: string; onclose: () => void } = $props();
</script>

<QueryClientProvider {client}>
  <ProvisionerKey {targetId} {onclose} />
</QueryClientProvider>
