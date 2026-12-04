<script lang="ts">
  import { AccessPage } from "#lib/features/access";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();
</script>

<AccessPage canAdmin={shell.can("admin")} />
