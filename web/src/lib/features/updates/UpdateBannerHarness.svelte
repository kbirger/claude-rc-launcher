<script lang="ts">
  // Test helper: UpdateBanner needs a query client in its context.
  import { QueryClientProvider } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { createQueryClient } from "#lib/shared/query";
  import type { HostInfo } from "../hosts";
  import RefreshBar from "../../shell/RefreshBar.svelte";
  import type { UpdateEntry } from "./api";
  import UpdateBanner from "./UpdateBanner.svelte";

  let {
    hosts,
    updates = [],
    full = true,
    canRun = true,
    onrun,
  }: {
    hosts: HostInfo[];
    updates?: UpdateEntry[];
    full?: boolean;
    canRun?: boolean;
    onrun?: (id: string, release?: string) => void;
  } = $props();
  const client = createQueryClient();
  let current = $state(untrack(() => hosts));

  export function setHosts(next: HostInfo[]) {
    current = next;
  }
</script>

<QueryClientProvider {client}>
  <!-- The shell has this bar. It listens to the query cache, which a banner that adds queries must survive. -->
  <RefreshBar />
  <UpdateBanner {full} {canRun} hosts={current} {updates} latestError={false} {onrun} />
</QueryClientProvider>
