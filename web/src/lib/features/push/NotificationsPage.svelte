<script lang="ts">
  import { resolve } from "$app/paths";
  import { inAppShell } from "../../shared/appshell";
  import NotifySwitch from "./NotifySwitch.svelte";

  // Any user can register a device. The role decides which messages the hub sends to it, and the text says which.
  let { canAdmin }: { canAdmin: boolean } = $props();
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Notifications</h2>
{#if inAppShell()}
  <!-- The app gets its notifications through its own channel, not through web push. -->
  <p class="text-sm text-muted-foreground">
    The app turns its notifications on and off on <a class="underline" href={resolve("/settings/phone-app")}>
      This phone
    </a>.
  </p>
{:else}
  <NotifySwitch {canAdmin} />
{/if}
