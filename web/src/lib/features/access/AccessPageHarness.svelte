<script lang="ts">
  // Test helper: the page needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import type { SudoResult } from "../sudo";
  import AccessPage from "./AccessPage.svelte";
  import type { SudoLink } from "./link";

  let {
    client,
    canAdmin,
    sudoResult,
    ondismisssudo,
    grantId,
    ongrantread,
    sudoLink,
    onsudolinkread,
  }: {
    client: QueryClient;
    canAdmin: boolean;
    sudoResult?: SudoResult;
    ondismisssudo?: () => void;
    grantId?: string;
    ongrantread?: () => void;
    sudoLink?: SudoLink;
    onsudolinkread?: () => void;
  } = $props();
</script>

<QueryClientProvider {client}>
  <AccessPage {canAdmin} {sudoResult} {ondismisssudo} {grantId} {ongrantread} {sudoLink} {onsudolinkread} />
</QueryClientProvider>
