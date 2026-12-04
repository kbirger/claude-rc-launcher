<script lang="ts">
  // Test helper: the page needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import SshPage from "./SshPage.svelte";
  import type { SudoResult } from "../sudo";

  let {
    client,
    target = null,
    provisioner = false,
    onclose,
    canAdmin,
    sudoResult,
    ondismisssudo,
  }: {
    client: QueryClient;
    target?: string | null;
    provisioner?: boolean;
    onclose?: () => void;
    canAdmin?: boolean;
    sudoResult?: SudoResult;
    ondismisssudo?: () => void;
  } = $props();
</script>

<QueryClientProvider {client}>
  <SshPage {target} {provisioner} {onclose} {canAdmin} {sudoResult} {ondismisssudo} />
</QueryClientProvider>
