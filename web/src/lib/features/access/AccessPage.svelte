<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import { ApproveSheet, GrantList, grantsQuery, statusQuery, type Grant } from "../ssh";
  import { SudoRequestList, type SudoResult } from "../sudo";
  import { PendingChanges } from "../sudo/devices";
  import { pendingGrant } from "./link";

  // The requests that wait for the owner: sudo (admin only) and SSH, with the active SSH grants. A sudo request needs no
  // SSH setup. The approval sheet is outside the status branches, so that a failed refetch cannot unmount it.
  let {
    canAdmin,
    sudoResult,
    ondismisssudo,
    grantId,
    ongrantread,
  }: {
    canAdmin: boolean;
    /** The result of a sudo approval, after the hub's callback sent the browser back here. */
    sudoResult?: SudoResult | undefined;
    ondismisssudo?: () => void;
    /** The grant of the `?grant=` link of a notification: its approval opens when it is pending. */
    grantId?: string | undefined;
    /** Called once the link was read, so that the page can drop it from the address. */
    ongrantread?: () => void;
  } = $props();

  const status = createQuery(() => statusQuery());
  const grants = createQuery(() => ({ ...grantsQuery(), enabled: grantId !== undefined }));
  // The grant as it was when the owner opened its approval.
  let approving = $state.raw<Grant | null>(null);

  // A tap on a notification opens the approval of its request once the list has it. A request that is no longer
  // pending opens nothing: the list shows how it ended.
  $effect(() => {
    if (grantId === undefined || !grants.data || !status.data?.setUp) return;
    approving = pendingGrant(grants.data, grantId) ?? approving;
    ongrantread?.();
  });
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Access requests</h2>
{#if sudoResult}
  <Alert.Root class="mb-3" variant={sudoResult.ok ? "default" : "destructive"} role="status">
    <Alert.Description class="flex flex-wrap items-center justify-between gap-3">
      <span>{sudoResult.text}</span>
      {#if ondismisssudo}
        <Button variant="outline" size="touch" onclick={ondismisssudo}>Dismiss</Button>
      {/if}
    </Alert.Description>
  </Alert.Root>
{/if}
{#if canAdmin}
  <SudoRequestList />
  <PendingChanges />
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
