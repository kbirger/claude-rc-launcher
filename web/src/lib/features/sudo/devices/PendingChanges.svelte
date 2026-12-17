<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ChangeApproval from "./ChangeApproval.svelte";
  import { authentikApproves, hasOpenChange, pendingChanges } from "./devices.svelte";
  import { denyChangeMutation, DEVICES_POLL_MS, devicesQuery } from "./queries";

  // The device changes that wait for the owner, for the Access requests page (admin only). Authentik can approve a
  // change when one of its nodes has authentik.
  // Inside the app shell, a phone that is a sudo device approves with its own key (`onapprovephone`), authentik's page
  // opens in a Chrome tab (`onopenstep`), and `ownKid` is this phone's device id.
  let {
    onapprovephone,
    onopenstep,
    ownKid,
    phonebusy = "",
  }: {
    onapprovephone?: (id: string) => void;
    onopenstep?: (id: string) => void;
    ownKid?: string | undefined;
    phonebusy?: string;
  } = $props();

  const client = useQueryClient();
  const devices = createQuery(() => ({
    ...devicesQuery(),
    refetchInterval: (query: { state: { data?: Parameters<typeof hasOpenChange>[0] } }) =>
      hasOpenChange(query.state.data) ? DEVICES_POLL_MS : false,
  }));
  const deny = createMutation(() => denyChangeMutation(client));
  const list = $derived(pendingChanges(devices.data));

  let problem = $state("");

  async function refuse(id: string) {
    problem = "";

    try {
      await deny.mutateAsync(id);
    } catch (error) {
      problem = error instanceof Error ? error.message : "The change failed.";
    }
  }
</script>

{#if list.length > 0}
  <Card.Root class="mb-3" size="sm">
    <Card.Header>
      <Card.Title>Sudo devices</Card.Title>
      <Card.Description>
        A change of the phones that can approve sudo commands. For a new phone, check that it shows the same
        fingerprint.
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-2">
      {#if problem}
        <Alert.Root variant="destructive" role="alert"><Alert.Description>{problem}</Alert.Description></Alert.Root>
      {/if}
      <ul class="grid min-w-0 gap-2">
        {#each list as change (change.id)}
          <ChangeApproval
            {change}
            authentik={authentikApproves(change, devices.data?.nodes)}
            own={ownKid !== undefined && change.op === "device-add" && change.device.kid === ownKid}
            denying={deny.isPending}
            ondeny={refuse}
            {onapprovephone}
            {onopenstep}
            {phonebusy}
          />
        {/each}
      </ul>
    </Card.Content>
  </Card.Root>
{/if}
