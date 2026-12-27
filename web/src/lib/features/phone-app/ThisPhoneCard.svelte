<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { resolve } from "$app/paths";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { hostsQuery } from "../hosts";
  import TestNotification from "../push/TestNotification.svelte";
  import {
    authentikApproves,
    catchUpMutation,
    DEVICES_KEY,
    devicesQuery,
    missingOf,
    pendingAddOf,
    type DeviceChange,
  } from "../sudo/devices";
  import { ThisPhoneModel, type ThisPhoneShell } from "./thisphone.svelte";

  // Inside the app shell, the Phone app page is about this phone: whether it approves SSH requests and sudo commands,
  // its notifications, and the app's login. The app does each step itself; the page only asks and shows the state.
  // The add of this phone as a sudo device needs one approval: authentik's page in a Chrome tab, or another phone.
  // Only an admin gets messages, so only an admin can ask for a test notification.
  let { shell, canAdmin }: { shell: ThisPhoneShell; canAdmin: boolean } = $props();

  // The bridge client does not change while the page is open.
  // svelte-ignore state_referenced_locally
  const model = new ThisPhoneModel(shell);
  const uid = $props.id();
  const client = useQueryClient();
  const sudoPending = $derived(model.status?.sudoPending === true || model.enrolled !== undefined);
  // A signer phone reads the devices too: a node that got sudo devices later may miss it (catch-up).
  const devices = createQuery(() => ({
    ...devicesQuery(),
    enabled: sudoPending || model.status?.sudoSigner === true,
  }));
  const hosts = createQuery(() => ({ ...hostsQuery(), enabled: model.status?.sudoSigner === true }));
  const catchUp = createMutation(() => catchUpMutation(client));
  const add = $derived(pendingAddOf(devices.data, model.status?.kid));
  const missing = $derived(missingOf(devices.data, model.status?.kid));
  const namesOf = (ids: string[]) => ids.map((id) => hosts.data?.find((host) => host.id === id)?.name || id).join(", ");

  /** Asks the hub to add this phone to the nodes that miss it. The add then waits for one approval. */
  async function addToMissing() {
    model.problem = "";

    try {
      await catchUp.mutateAsync(missing.kid);
    } catch (error) {
      model.problem = error instanceof Error ? error.message : "The change failed.";
    }
  }

  $effect(() => {
    void model.load();
  });

  async function addSudo() {
    await model.addSudo();
    await client.invalidateQueries({ queryKey: DEVICES_KEY });
  }

  async function approveAdd(changeId: string) {
    await model.approveAdd(changeId);
    await client.invalidateQueries({ queryKey: DEVICES_KEY });
  }
</script>

{#snippet approval(change: DeviceChange)}
  {#if authentikApproves(change, devices.data?.nodes)}
    <p data-sudo-step="authentik">
      One more step: approve this phone with your authentik passkey. It opens in Chrome and comes back here.
    </p>
    {#if change.shortFingerprint}
      <p class="text-muted-foreground">Authentik shows this fingerprint. Approve only if it matches:</p>
      <p data-fingerprint class="font-mono font-semibold">{change.shortFingerprint}</p>
    {/if}
    <div>
      <Button size="touch" disabled={model.busy} onclick={() => void approveAdd(change.id)}>
        Approve with authentik
      </Button>
    </div>
  {:else}
    <p data-sudo-step="phone">
      One more step: approve this phone on
      <a class="underline" href={resolve("/access")}>Access requests</a> with a phone that already approves sudo.
    </p>
  {/if}
{/snippet}

<Card.Root data-this-phone>
  <Card.Header>
    <Card.Title>This phone</Card.Title>
    <Card.Description>The app approves requests with a key that never leaves this phone.</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4">
    {#if model.problem}
      <Alert.Root variant="destructive" role="alert">
        <Alert.Description>{model.problem}</Alert.Description>
      </Alert.Root>
    {/if}
    {#if model.status}
      {@const status = model.status}
      <p class="text-sm" data-phone-joined={status.joined}>
        {#if status.joined}
          This phone approves SSH requests. Its key is {model.keyText}.
        {:else}
          This phone does not approve SSH requests yet. Join it, then confirm it in SSH access, under Unlock methods,
          with the code that the phone shows.
        {/if}
      </p>
      {#if status.sudoPending !== undefined}
        <div class="grid gap-2 text-sm" data-phone-sudo>
          {#if status.sudoSigner}
            <p>This phone approves sudo commands too, with the same key.</p>
            {#if add}
              {@render approval(add)}
            {:else if missing.hosts.length > 0}
              <p data-sudo-missing>{namesOf(missing.hosts)} does not trust this phone yet.</p>
              <div>
                <Button
                  variant="outline"
                  size="touch"
                  disabled={model.busy || catchUp.isPending}
                  onclick={() => void addToMissing()}
                >
                  Add to {namesOf(missing.hosts)}
                </Button>
              </div>
            {/if}
            {#if missing.unapprovable.length > 0}
              <p class="text-muted-foreground" data-sudo-unapprovable>
                {namesOf(missing.unapprovable)} trusts nothing that could approve this phone. Pin it there with the install
                options of sudo.
              </p>
            {/if}
          {:else if sudoPending}
            {#if add}
              {@render approval(add)}
            {:else if devices.isPending}
              <p class="text-muted-foreground">Loading the approval...</p>
            {:else}
              <p class="text-muted-foreground">
                The add is approved. This phone approves sudo once a node takes it, usually within a minute.
              </p>
            {/if}
          {:else if status.kid}
            <p>
              This phone can also approve sudo commands. Adding it needs one approval by authentik or a phone that
              already approves sudo.
            </p>
            <div>
              <Button variant="outline" size="touch" disabled={model.busy} onclick={() => void addSudo()}>
                Approve sudo with this phone
              </Button>
            </div>
          {:else}
            <p class="text-muted-foreground">Join first. Then this phone can also approve sudo commands.</p>
          {/if}
        </div>
      {/if}
      <div class="flex items-center gap-3">
        <Switch
          id="{uid}-push"
          bind:checked={() => status.push, (on) => void model.setPush(on)}
          disabled={model.busy}
        />
        <Label for="{uid}-push">Notifications for requests</Label>
      </div>
      {#if canAdmin && status.push}
        <TestNotification />
      {/if}
      <div class="flex flex-wrap gap-2">
        {#if status.joined}
          <Button variant="outline" size="touch" disabled={model.busy} onclick={model.leave}>Leave</Button>
        {:else}
          <Button size="touch" disabled={model.busy} onclick={model.join}>Join</Button>
        {/if}
        <Button variant="outline" size="touch" disabled={model.busy} onclick={() => void model.logout()}>
          Log out of the app
        </Button>
      </div>
    {:else if !model.problem}
      <p class="text-sm text-muted-foreground">Asking the app...</p>
    {/if}
  </Card.Content>
</Card.Root>
