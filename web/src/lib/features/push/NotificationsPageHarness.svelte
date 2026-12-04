<script lang="ts">
  // Test helper: the view under test.
  import NotificationsPage from "./NotificationsPage.svelte";

  let { canAdmin }: { canAdmin: boolean } = $props();
</script>

<NotificationsPage {canAdmin} />
