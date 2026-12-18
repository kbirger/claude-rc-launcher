<script lang="ts">
  // Test helper: the banner needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import PasskeyStepBanner from "./PasskeyStepBanner.svelte";

  let { client }: { client: QueryClient } = $props();
</script>

<QueryClientProvider {client}>
  <PasskeyStepBanner path="/settings/ssh" />
</QueryClientProvider>
