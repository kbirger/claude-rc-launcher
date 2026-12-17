<script lang="ts">
  import { resolve } from "$app/paths";
  import { inAppShell } from "../../shared/appshell";
  import NotifySwitch from "./NotifySwitch.svelte";

  // Only an admin can register a device. The switch is not mounted for anyone else, so no push route is called.
  let { canAdmin }: { canAdmin: boolean } = $props();
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Notifications</h2>
{#if canAdmin && inAppShell()}
  <!-- The app gets its notifications through its own channel, not through web push. -->
  <p class="text-sm text-muted-foreground">
    The app turns its notifications on and off on <a class="underline" href={resolve("/settings/phone-app")}>
      This phone
    </a>.
  </p>
{:else if canAdmin}
  <NotifySwitch />
{:else}
  <p class="text-sm text-muted-foreground">Only an admin can turn on notifications.</p>
{/if}
