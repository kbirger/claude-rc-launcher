<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { createQuery } from "@tanstack/svelte-query";
  import { instancesQuery } from "../instances/queries";
  import type { SudoRequest } from "./api";

  // One sudo request of the Sudo requests card. The row reads the instances of its node with a query of its own, made
  // when the row mounts. A query that a derived list makes, as `createQueries` does, adds to the query cache while
  // Svelte works out that list, and Svelte refuses that change (state_unsafe_mutation).
  let {
    item,
    nodeName,
    now,
    denying,
    ondeny,
    onapprovephone,
    onopenstep,
    phonebusy = "",
  }: {
    item: SudoRequest;
    nodeName: string;
    now: number;
    denying: boolean;
    ondeny: (id: string) => void;
    /** Inside the app shell, when this phone is a sudo device: it approves with its own key. */
    onapprovephone?: (id: string) => void;
    /** Inside the app shell: authentik's page opens in a Chrome tab, since the web view has no passkeys. */
    onopenstep?: (id: string) => void;
    /** The id that the phone works on now. */
    phonebusy?: string;
  } = $props();

  const instances = createQuery(() => instancesQuery(item.nodeId));
  const instanceName = $derived(
    instances.data?.find((instance) => instance.id === item.instanceId)?.name || item.instanceId,
  );
  const timeLeft = $derived.by(() => {
    if (item.expiresAt <= now) return "Expired";
    const minutes = Math.floor((item.expiresAt - now) / 60_000);
    return minutes < 1 ? "Less than 1 min left" : `${minutes} min left`;
  });
</script>

<li data-sudo={item.id} class="grid min-w-0 gap-2 rounded-lg border bg-card p-3">
  <div class="grid min-w-0 gap-0.5 text-sm">
    <span class="font-medium [overflow-wrap:anywhere]">{nodeName} · {instanceName}</span>
    {#if item.reason}<span class="text-muted-foreground [overflow-wrap:anywhere]">{item.reason}</span>{/if}
    <span class="text-muted-foreground">{timeLeft}</span>
  </div>
  <div class="flex flex-wrap gap-2">
    {#if onapprovephone}
      <Button size="touch" disabled={phonebusy !== ""} onclick={() => onapprovephone(item.id)}>
        {phonebusy === item.id ? "Approving..." : "Approve with this phone"}
      </Button>
    {:else if item.deviceOnly}
      <!-- The node takes only device tickets: authentik cannot approve here. -->
      <span class="self-center text-sm font-medium">Approve on your phone</span>
    {:else if onopenstep}
      <Button size="touch" disabled={phonebusy !== ""} onclick={() => onopenstep(item.id)}>
        {phonebusy === item.id ? "Waiting for Chrome..." : "Approve with authentik"}
      </Button>
    {:else}
      <Button size="touch" externalHref={item.link} target="_blank" rel="noopener noreferrer">Open</Button>
    {/if}
    <Button variant="outline" size="touch" disabled={denying} onclick={() => ondeny(item.id)}>Deny</Button>
  </div>
</li>
