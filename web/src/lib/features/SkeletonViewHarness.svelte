<script lang="ts">
  // Test helper: shows one view inside a query client, so a test can mount any view with its props.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import type { Component } from "svelte";

  let {
    client,
    view,
    props = {},
  }: { client: QueryClient; view: Component<Record<string, unknown>>; props?: Record<string, unknown> } = $props();
  const View = $derived(view);
</script>

<QueryClientProvider {client}>
  <View {...props} />
</QueryClientProvider>
