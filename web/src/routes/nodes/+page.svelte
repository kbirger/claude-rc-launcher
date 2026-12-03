<script lang="ts">
  import CardSkeleton from "#lib/components/CardSkeleton.svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { NodeList, renameHostMutation } from "#lib/features/hosts";
  import { instancesHref } from "#lib/features/instances";
  import { UpdateOutput, lastEntry, showsFinishedPanel } from "#lib/features/updates";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();
  const rename = createMutation(() => renameHostMutation(useQueryClient()));
  // The latest release is the same for every machine: the hub reports it as the target.
  const latest = $derived(
    shell.hosts.find((entry) => entry.id === "local")?.target ?? shell.hosts.find((entry) => entry.target)?.target,
  );
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Nodes</h2>
<!-- A tap on a node shows the instances of that node. -->
{#if shell.hostsLoading}
  <CardSkeleton label="Loading nodes..." count={3} />
{:else}
  <NodeList
    hosts={shell.hosts}
    onselect={(id) => void goto(instancesHref(id))}
    {latest}
    onrename={shell.can("write") ? (id, name) => rename.mutateAsync({ id, name }) : undefined}
    updateHref={shell.can("admin") ? resolve("/updates") : undefined}
  />
{/if}
{#each shell.hosts as h (h.id)}
  {#if showsFinishedPanel(lastEntry(shell.updates, h.id))}
    <div class="mt-3"><UpdateOutput host={h.id} open={false} /></div>
  {/if}
{/each}
