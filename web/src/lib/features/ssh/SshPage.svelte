<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Accordion from "#lib/components/ui/accordion/index.js";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import CheckPasskey from "./CheckPasskey.svelte";
  import MigrationBanner from "./MigrationBanner.svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import ApproveSheet from "./ApproveSheet.svelte";
  import NodeAccess from "./NodeAccess.svelte";
  import PasskeyStepBanner from "./PasskeyStepBanner.svelte";
  import { createSshPageModel } from "./page.svelte";
  import ProvisionerKey from "./ProvisionerKey.svelte";
  import RecoveryFlow from "./RecoveryFlow.svelte";
  import SetupForm from "./SetupForm.svelte";
  import TargetList from "./TargetList.svelte";
  import TargetWizard from "./TargetWizard.svelte";
  import UnlockMethods from "./UnlockMethods.svelte";

  // The SSH page. The page model chooses the open sheet from the link (`target`, `provisioner`) and the buttons, and
  // which accordion sections are open.
  let {
    target = null,
    provisioner = false,
    onclose,
    canAdmin = false,
  }: { target?: string | null; provisioner?: boolean; onclose?: () => void; canAdmin?: boolean } = $props();

  const model = createSshPageModel({
    client: useQueryClient(),
    target: () => target,
    provisioner: () => provisioner,
    onclose: () => onclose?.(),
  });
  const query = model.status;
  const sheet = $derived(model.sheet);
  // A set-up hub shows its content in accordion sections. The setup form keeps its own page.
  const grouped = $derived(!model.holding && query.data?.setUp === true);
  // A hub on the vault lists its unlock slots. An older hub keeps one method until its keys move to the vault.
  const vault = $derived(query.data?.vaultVersion === 2);
  const legacyPasskey = $derived(
    canAdmin && !vault && query.data?.method === "prf" ? (query.data.credentialId ?? "") : "",
  );
</script>

<h2 class="font-heading mb-3 text-lg font-bold">SSH access</h2>
<PasskeyStepBanner path="/settings/ssh" />
{#if model.holding || (query.data && !query.data.setUp)}
  <SetupForm bind:holding={model.holding} />
{:else if query.isPending}
  <RowsSkeleton label="Loading SSH access..." />
{:else}
  {#if query.error}
    <Alert.Root variant="destructive">
      <Alert.Description>Could not load SSH access: {query.error.message}</Alert.Description>
    </Alert.Root>
  {/if}
  {#if grouped && query.data}
    {#if !query.error}
      <p class="text-sm text-muted-foreground">
        {#if vault}
          {model.slotCount}
          {model.slotCount === 1 ? "unlock method" : "unlock methods"}.
        {:else}
          Unlock method: {query.data.method === "prf" ? "passkey" : "passphrase"}.
        {/if}
        {model.nodeCount}
        {model.nodeCount === 1 ? "node" : "nodes"}.
      </p>
      {#if query.data.vaultVersion === 1 && canAdmin}
        <MigrationBanner status={query.data} />
      {/if}
      {#if model.pending.length > 0}
        <Alert.Root class="mt-3" role="status">
          <Alert.Description class="flex flex-wrap items-center justify-between gap-3">
            <span>
              {model.pending.length}
              {model.pending.length === 1 ? "target needs its key recovered." : "targets need their keys recovered."}
            </span>
            <Button size="touch" onclick={model.recover}>Recover keys</Button>
          </Alert.Description>
        </Alert.Root>
      {/if}
    {/if}
    <!-- This block is outside the status branches too, so that a failed refetch keeps the passkey check result. -->
    {#if legacyPasskey || !query.error}
      <div class="mt-3 grid gap-3">
        {#if legacyPasskey}
          <CheckPasskey credentialId={legacyPasskey} busy={model.busy} />
        {/if}
        {#if !query.error}
          <div>
            <Button variant="outline" size="touch" onclick={model.recover}>
              {#if vault}
                Lost every unlock method? Recover
              {:else}
                {query.data.method === "passphrase" ? "Forgot your passphrase? Recover" : "Lost your passkey? Recover"}
              {/if}
            </Button>
          </div>
        {/if}
      </div>
    {/if}
    <!-- The accordion is outside the status branches, so that a failed refetch keeps the open sections. -->
    <Accordion.Root
      type="multiple"
      class="mt-2"
      bind:value={() => model.sections.open, (value) => model.sections.setOpen(value)}
    >
      <Accordion.Item value="targets">
        <Accordion.Trigger>Targets</Accordion.Trigger>
        <Accordion.Content class="grid gap-3">
          <p class="text-muted-foreground">
            A target is a machine that you connect to. The hub holds one key for each target.
          </p>
          <TargetList onapprove={model.approve} />
          <div>
            <Button size="touch" onclick={model.addTarget}>Add target</Button>
          </div>
        </Accordion.Content>
      </Accordion.Item>
      <Accordion.Item value="nodes">
        <Accordion.Trigger>Nodes</Accordion.Trigger>
        <Accordion.Content class="grid gap-3">
          <p class="text-muted-foreground">
            A node is a machine that runs the launcher. Choose which nodes can ask for SSH access, and the address that
            targets see for each.
          </p>
          <NodeAccess nodes={query.data.nodes} />
        </Accordion.Content>
      </Accordion.Item>
      {#if vault && canAdmin}
        <Accordion.Item value="unlock">
          <Accordion.Trigger>Unlock methods</Accordion.Trigger>
          <Accordion.Content>
            <UnlockMethods status={query.data} busy={model.busy} />
          </Accordion.Content>
        </Accordion.Item>
      {/if}
    </Accordion.Root>
  {/if}
{/if}
<!-- Each sheet reads its props once, so #key mounts a fresh one for each id. -->
{#if sheet?.kind === "wizard" && query.data?.setUp && !model.holding}
  {#key sheet.id ?? ""}
    <TargetWizard targetId={sheet.id} status={query.data} onclose={model.closeSheet} />
  {/key}
{/if}
{#if sheet?.kind === "provisioner" && query.data?.setUp && !model.holding}
  {#key sheet.id}
    <ProvisionerKey targetId={sheet.id} onclose={model.closeSheet} />
  {/key}
{/if}
{#if model.recovering && query.data?.setUp && !model.holding}
  <RecoveryFlow status={query.data} onclose={model.closeRecovery} />
{/if}
{#if sheet?.kind === "approve" && query.data?.setUp && !model.holding}
  {#key sheet.grant.id}
    <ApproveSheet grant={sheet.grant} status={query.data} onclose={model.closeSheet} />
  {/key}
{/if}
