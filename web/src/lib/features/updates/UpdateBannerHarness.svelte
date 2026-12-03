<script lang="ts">
  // Test helper: UpdateBanner needs a query client in its context.
  import { QueryClientProvider } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { createQueryClient } from "#lib/shared/query";
  import type { HostInfo } from "../hosts";
  import UpdateBanner from "./UpdateBanner.svelte";

  let {
    hosts,
    full = true,
    onrun,
  }: { hosts: HostInfo[]; full?: boolean; onrun?: (id: string, release?: string) => void } = $props();
  const client = createQueryClient();
  let current = $state(untrack(() => hosts));

  export function setHosts(next: HostInfo[]) {
    current = next;
  }
</script>

<QueryClientProvider {client}>
  <UpdateBanner {full} hosts={current} updates={[]} latestError={false} {onrun} />
</QueryClientProvider>
