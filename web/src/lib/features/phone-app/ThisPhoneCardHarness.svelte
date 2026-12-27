<script lang="ts">
  // Test helper: the card needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import ThisPhoneCard from "./ThisPhoneCard.svelte";
  import type { ThisPhoneShell } from "./thisphone.svelte";

  let { client, shell, canAdmin = true }: { client: QueryClient; shell: ThisPhoneShell; canAdmin?: boolean } = $props();
</script>

<QueryClientProvider {client}>
  <ThisPhoneCard {shell} {canAdmin} />
</QueryClientProvider>
