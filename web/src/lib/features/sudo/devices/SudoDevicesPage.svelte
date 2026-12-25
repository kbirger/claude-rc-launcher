<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { resolve } from "$app/paths";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ConfirmDialog, { type Ask } from "../../../shared/ui/ConfirmDialog.svelte";
  import { appShell } from "../../../shared/appshell";
  import { hostsQuery } from "../../hosts";
  import {
    hasOpenChange,
    missingOf,
    nodeRows,
    pendingChanges,
    pinnedDevices,
    pinnedNodeNames,
    shortOf,
  } from "./devices.svelte";
  import { catchUpMutation, DEVICES_POLL_MS, devicesQuery, removeDeviceMutation } from "./queries";
  import type { EnrolledDevice, PinnedDevice } from "./api";

  // The Sudo devices page (admin only): the phones that can approve sudo commands, what each node did with them, and
  // the remove of a device. A phone is added from the Android app. A change waits for approval on the Access requests
  // page.
  let { canAdmin }: { canAdmin: boolean } = $props();

  const client = useQueryClient();
  const devices = createQuery(() => ({
    ...devicesQuery(),
    enabled: canAdmin,
    refetchInterval: (query: { state: { data?: Parameters<typeof hasOpenChange>[0] } }) =>
      hasOpenChange(query.state.data) ? DEVICES_POLL_MS : false,
  }));
  const hosts = createQuery(() => ({ ...hostsQuery(), enabled: canAdmin }));
  const remove = createMutation(() => removeDeviceMutation(client));
  const catchUp = createMutation(() => catchUpMutation(client));
  const hostName = (id: string) => hosts.data?.find((host) => host.id === id)?.name || id;
  const namesOf = (ids: string[]) => ids.map(hostName).join(", ");

  async function addToMissing(kid: string) {
    problem = "";

    try {
      await catchUp.mutateAsync(kid);
    } catch (error) {
      problem = error instanceof Error ? error.message : "The change failed.";
    }
  }
  const waiting = $derived(pendingChanges(devices.data));
  let ask = $state<Ask | null>(null);
  // Inside the app shell: the device id of this phone's key, to mark its row.
  const shell = appShell();
  let thisKid = $state("");

  $effect(() => {
    shell
      ?.phone()
      .then((phone) => (thisKid = phone.kid ?? ""))
      .catch(() => (thisKid = ""));
  });
  let problem = $state("");

  const REMOVE_BODY =
    "A trusted device approves the removal before the nodes drop the phone. If the hub may be compromised, also remove a lost phone on each node by hand: a changed hub can hold a removal back from a node.";

  const pinned = $derived(pinnedDevices(devices.data));

  function confirmRemove(device: Pick<EnrolledDevice | PinnedDevice, "kid" | "name">) {
    ask = {
      title: `Remove ${device.name}?`,
      body: REMOVE_BODY,
      label: "Remove device",
      destructive: true,
      run: async () => {
        problem = "";

        try {
          await remove.mutateAsync(device.kid);
        } catch (error) {
          problem = error instanceof Error ? error.message : "The change failed.";
        }
      },
    };
  }
</script>

{#if canAdmin}
  <h2 class="mb-3 font-heading text-lg font-bold">Sudo devices</h2>
  <p class="mb-3 text-sm text-muted-foreground">
    Phones that can approve sudo commands, next to authentik. Each node keeps its own list.
  </p>
  <p class="mb-3 text-sm text-muted-foreground" data-add-from-app>
    {#if shell}
      To add this phone, open <a class="underline" href={resolve("/settings/phone-app")}>This phone</a>.
    {:else}
      Add a phone from the Claude RC app, on its This phone page. You can also pin a phone's key when you set up sudo on
      a node.
    {/if}
  </p>
  {#if devices.error}
    <Alert.Root variant="destructive" class="mb-3">
      <Alert.Description>Could not load the devices: {devices.error.message}</Alert.Description>
    </Alert.Root>
  {/if}
  {#if problem}
    <Alert.Root variant="destructive" class="mb-3" role="alert">
      <Alert.Description>{problem}</Alert.Description>
    </Alert.Root>
  {/if}
  {#if waiting.length > 0}
    <Alert.Root class="mb-3" role="status">
      <Alert.Description>
        {waiting.length === 1 ? "A change waits" : `${waiting.length} changes wait`} for approval on the
        <a class="underline" href={resolve("/access")}>Access requests</a> page.
      </Alert.Description>
    </Alert.Root>
  {/if}
  {#if devices.isPending}
    <RowsSkeleton label="Loading devices..." />
  {:else if devices.data}
    {#if devices.data.devices.length === 0 && pinned.length === 0}
      <p class="text-sm text-muted-foreground">No device is added yet.</p>
    {/if}
    <ul class="grid gap-2">
      {#each devices.data.devices as device (device.kid)}
        <li data-device={device.kid}>
          <Card.Root size="sm">
            <Card.Header>
              <Card.Title class="flex flex-wrap items-center gap-2">
                {device.name}
                {#if device.kid === thisKid}<Badge variant="secondary" data-this-phone>This phone</Badge>{/if}
              </Card.Title>
              <Card.Description class="font-mono">{shortOf(device.fingerprint)}</Card.Description>
            </Card.Header>
            <Card.Content class="grid gap-2">
              <ul class="grid gap-1 text-sm">
                {#each nodeRows(device, devices.data, hostName) as row (row.host)}
                  <li class="flex min-w-0 justify-between gap-3">
                    <span class="min-w-0 [overflow-wrap:anywhere]">{row.name}</span>
                    <span class="text-muted-foreground">{row.text}</span>
                  </li>
                {/each}
              </ul>
              {@const missing = missingOf(devices.data, device.kid)}
              {#if missing.unapprovable.length > 0}
                <p class="text-sm text-muted-foreground" data-unapprovable>
                  {namesOf(missing.unapprovable)} trusts nothing that could approve this phone. Pin it there with the install
                  options of sudo.
                </p>
              {/if}
              <div class="flex flex-wrap gap-2">
                {#if missing.hosts.length > 0}
                  <Button
                    size="touch"
                    data-catch-up
                    disabled={catchUp.isPending}
                    onclick={() => void addToMissing(device.kid)}
                  >
                    Add to {namesOf(missing.hosts)}
                  </Button>
                {/if}
                <Button
                  variant="outline"
                  size="touch"
                  disabled={remove.isPending}
                  onclick={() => confirmRemove(device)}
                >
                  Remove
                </Button>
              </div>
            </Card.Content>
          </Card.Root>
        </li>
      {/each}
      {#each pinned as device (device.kid)}
        <li data-pinned={device.kid}>
          <Card.Root size="sm">
            <Card.Header>
              <Card.Title class="flex flex-wrap items-center gap-2">
                {device.name}
                <Badge variant="secondary">Pinned on the node</Badge>
              </Card.Title>
              <Card.Description class="font-mono">{shortOf(device.fingerprint)}</Card.Description>
            </Card.Header>
            <Card.Content class="grid gap-2">
              <p class="text-sm text-muted-foreground">
                The hub did not add this device: it was pinned when the node was installed, or a removal did not reach
                the node. Remove sends a removal to every node with sudo.
              </p>
              <ul class="grid gap-1 text-sm">
                {#each pinnedNodeNames(device, hostName) as row (row.host)}
                  <li class="flex min-w-0 justify-between gap-3">
                    <span class="min-w-0 [overflow-wrap:anywhere]">{row.name}</span>
                    <span class="text-muted-foreground">pinned</span>
                  </li>
                {/each}
              </ul>
              <div>
                <Button
                  variant="outline"
                  size="touch"
                  disabled={remove.isPending}
                  onclick={() => confirmRemove(device)}
                >
                  Remove
                </Button>
              </div>
            </Card.Content>
          </Card.Root>
        </li>
      {/each}
    </ul>
  {/if}
  <ConfirmDialog bind:ask />
{/if}
