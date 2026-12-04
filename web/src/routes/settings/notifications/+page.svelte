<script lang="ts">
  import NotificationsPage from "#lib/features/push/NotificationsPage.svelte";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();
</script>

<NotificationsPage canAdmin={shell.can("admin")} />
