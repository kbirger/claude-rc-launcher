<script lang="ts">
  // Test helper: the page needs the shell and a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import { sessionHosts, type HostInfo } from "#lib/features/hosts";
  import { setShell } from "#lib/shell/context";
  import Page from "./+page.svelte";

  let { client, hosts }: { client: QueryClient; hosts: HostInfo[] } = $props();
  setShell({
    now: new Date("2026-11-30T12:00:00Z"),
    get hosts() {
      return hosts;
    },
    get sessionHosts() {
      return sessionHosts(hosts);
    },
    nodes: {
      get selected() {
        return [] as string[];
      },
      toggle: () => {},
      clear: () => {},
    },
    can: () => true,
  } as never);
</script>

<QueryClientProvider {client}>
  <Page />
</QueryClientProvider>
