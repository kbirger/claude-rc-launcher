<script lang="ts">
  import NotifySwitch from "./NotifySwitch.svelte";

  // Only an admin can register a device. The switch is not mounted for anyone else, so no push route is called.
  let { canAdmin }: { canAdmin: boolean } = $props();
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Notifications</h2>
{#if canAdmin}
  <NotifySwitch />
{:else}
  <p class="text-sm text-muted-foreground">Only an admin can turn on notifications.</p>
{/if}
