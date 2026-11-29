<script lang="ts">
  // Test helper: SessionView needs a query client in its context.
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import SessionView from "./SessionView.svelte";

  type Props = {
    view: "touched" | "changed" | "folder" | "permissions" | "blocked";
    client: QueryClient;
    path?: string;
    canWrite?: boolean;
    session?: string;
  };
  let { view, client, path = "", canWrite = false, session = "s1" }: Props = $props();
</script>

<QueryClientProvider {client}>
  <SessionView
    host="h"
    instance="i"
    {session}
    {view}
    {path}
    {canWrite}
    hidden={false}
    file=""
    now={Date.parse("2026-11-12T11:00:00Z")}
  />
</QueryClientProvider>
