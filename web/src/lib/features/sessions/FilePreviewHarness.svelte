<script lang="ts">
  // Test helper: FilePreview needs a query client in its context.
  import { QueryClientProvider } from "@tanstack/svelte-query";
  import { createQueryClient } from "#lib/shared/query";
  import FilePreview from "./FilePreview.svelte";

  type Props = { file: string; abs?: boolean; root?: string };
  let { file, abs = false, root }: Props = $props();
  const client = createQueryClient();
</script>

<QueryClientProvider {client}>
  <FilePreview host="h" instance="i" session="s" {file} {abs} {root} back="/" />
</QueryClientProvider>
