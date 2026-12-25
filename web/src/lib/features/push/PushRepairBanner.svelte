<script lang="ts">
  import { resolve } from "$app/paths";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { repairPush, type PushApi } from "./subscription.svelte";

  // At app start, a device that chose notifications registers its subscription with the hub again, so that a lost
  // subscription comes back by itself and the hub knows the user's role of now. When the browser blocks the
  // notifications, a banner says so.
  let { signedIn, api }: { signedIn: boolean; api?: PushApi } = $props();

  let started = false;
  let blocked = $state(false);

  $effect(() => {
    if (!signedIn || started) return;
    started = true;
    void repairPush(api).then((result) => (blocked = result === "blocked"));
  });
</script>

{#if blocked}
  <Alert.Root role="status" class="border-l-[3px] border-l-warning">
    <Alert.Description class="text-foreground">
      <span>
        Notifications are on for this device, but the browser does not allow them.
        <a class="underline" href={resolve("/settings/notifications")} onclick={() => (blocked = false)}>
          Open Notifications
        </a>
      </span>
    </Alert.Description>
  </Alert.Root>
{/if}
