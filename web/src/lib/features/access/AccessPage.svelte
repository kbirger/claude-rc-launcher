<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import { ApproveSheet, GrantList, statusQuery, type Grant } from "../ssh";
  import { SudoRequestList } from "../sudo";

  // The requests that wait for the owner: sudo (admin only) and SSH, with the active SSH grants. A sudo request needs no
  // SSH setup. The approval sheet is outside the status branches, so that a failed refetch cannot unmount it.
  let { canAdmin }: { canAdmin: boolean } = $props();

  const status = createQuery(() => statusQuery());
  // The grant as it was when the owner opened its approval.
  let approving = $state.raw<Grant | null>(null);
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Access requests</h2>
{#if canAdmin}
  <SudoRequestList />
{/if}
{#if status.error}
  <Alert.Root variant="destructive">
    <Alert.Description>Could not load SSH access: {status.error.message}</Alert.Description>
  </Alert.Root>
{/if}
{#if status.isPending}
  <RowsSkeleton label="Loading requests..." />
{:else if status.data?.setUp}
  <h3 class="font-heading mb-2 font-bold">SSH requests</h3>
  <GrantList onapprove={(grant) => (approving = grant)} />
{:else if status.data}
  <p class="text-sm text-muted-foreground">SSH access is not set up.</p>
  <Button variant="outline" size="touch" class="mt-2" href={resolve("/settings/ssh")}>Set up SSH access</Button>
{/if}
{#if approving && status.data?.setUp}
  {#key approving.id}
    <ApproveSheet grant={approving} status={status.data} onclose={() => (approving = null)} />
  {/key}
{/if}
