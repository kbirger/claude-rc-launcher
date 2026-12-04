<script lang="ts">
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { onMount } from "svelte";
  import { createPushSubscriptionModel } from "./subscription.svelte";

  // A switch that makes this browser receive a push notification for each request. It says so when the browser
  // cannot do push. The subscription model holds the state and the permission flow.
  const model = createPushSubscriptionModel();

  onMount(() => void model.sync());
</script>

{#if model.supported}
  <section class="grid gap-1 rounded-lg border bg-card p-3">
    <Label class="flex min-h-11 items-center justify-between gap-3">
      <span class="font-medium">Notify this device</span>
      <!-- The switch shows the state that stays: model.on changes only when the change succeeds. -->
      <Switch bind:checked={() => model.on, (want) => void model.change(want)} disabled={model.busy || model.denied} />
    </Label>
    <p class="text-sm text-muted-foreground">
      Get a notification on this device when a node asks for SSH or sudo access.
    </p>
    {#if model.denied}
      <p class="text-sm text-muted-foreground">
        Notifications are blocked for this site. To turn them on, allow notifications for this site in your browser
        settings, then reload this page.
      </p>
    {/if}
    {#if model.problem}
      <p role="alert" class="text-sm text-destructive">{model.problem}</p>
    {/if}
  </section>
{:else}
  <p class="text-sm text-muted-foreground">This browser cannot receive notifications.</p>
{/if}
