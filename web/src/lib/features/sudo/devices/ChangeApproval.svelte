<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { createQuery } from "@tanstack/svelte-query";
  import { hostsQuery } from "../../hosts";
  import type { DeviceChange } from "./api";
  import { sudoOpenPath } from "../result";
  import { ADD_WARNING, REMOVE_NOTE, changeNodeNames } from "./devices.svelte";

  // One pending device change of the Access requests page. `authentik`: authentik can approve it, through the hub page
  // `/sudo/open/:id`. Without it, only a phone that already approves sudo can.
  // Inside the app shell, a phone that is a sudo device approves with its own key (`onapprovephone`), and authentik's
  // page opens in a Chrome tab (`onopenstep`), since the web view has no passkeys. `own` marks the add of this phone,
  // which this phone cannot approve.
  let {
    change,
    authentik,
    denying,
    ondeny,
    onapprovephone,
    onopenstep,
    own = false,
    phonebusy = "",
  }: {
    change: DeviceChange;
    authentik: boolean;
    denying: boolean;
    ondeny: (id: string) => void;
    onapprovephone?: (id: string) => void;
    onopenstep?: (id: string) => void;
    own?: boolean;
    phonebusy?: string;
  } = $props();

  const hosts = createQuery(() => hostsQuery());
  const hostName = (id: string) => hosts.data?.find((host) => host.id === id)?.name;
  const nodeNames = $derived(changeNodeNames(change, hostName).join(", "));
  const adding = $derived(change.op === "device-add");
  const openPath = $derived(sudoOpenPath(change.id));
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
</script>

<li data-change={change.id} class="grid min-w-0 gap-2 rounded-lg border bg-card p-3">
  <h4 class="font-heading font-bold">Device change</h4>
  <div class="grid min-w-0 gap-0.5 text-sm">
    <span class="{wrap} font-medium">
      {adding ? "Add" : "Remove"} the device {change.device.name ?? change.device.kid}
    </span>
    <span class="text-muted-foreground">Started by {change.by}</span>
    <span class="{wrap} text-muted-foreground">Nodes: {nodeNames}</span>
  </div>
  {#if own}
    <p data-own class="text-sm font-medium">
      This is the add of this phone. It needs one approval from somewhere else.
    </p>
  {:else if adding}
    {#if change.shortFingerprint}
      <p data-fingerprint class="font-mono text-2xl font-bold tracking-wide">{change.shortFingerprint}</p>
    {/if}
    <p role="note" class="text-sm font-semibold text-destructive">{ADD_WARNING}</p>
  {:else}
    <p class="text-sm text-muted-foreground">{REMOVE_NOTE}</p>
  {/if}
  <div class="flex flex-wrap items-center gap-2">
    {#if onapprovephone && !own}
      <Button size="touch" disabled={phonebusy !== ""} onclick={() => onapprovephone(change.id)}>
        {phonebusy === change.id ? "Approving..." : "Approve with this phone"}
      </Button>
    {:else if authentik && onopenstep}
      <Button size="touch" disabled={phonebusy !== ""} onclick={() => onopenstep(change.id)}>
        {phonebusy === change.id ? "Waiting for Chrome..." : "Approve with authentik"}
      </Button>
    {:else if authentik}
      <Button size="touch" externalHref={openPath} target="_blank" rel="noopener noreferrer">Open</Button>
    {:else}
      <span class="text-sm font-medium">Approve on a phone that already approves sudo</span>
    {/if}
    <Button variant="outline" size="touch" disabled={denying} onclick={() => ondeny(change.id)}>Deny</Button>
  </div>
</li>
