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
    back?: boolean;
    split?: boolean;
    file?: string;
  };
  let {
    view,
    client,
    path = "",
    canWrite = false,
    session = "s1",
    back = true,
    split = false,
    file = "",
  }: Props = $props();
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
    {file}
    {back}
    {split}
    now={Date.parse("2026-11-12T11:00:00Z")}
  />
</QueryClientProvider>
