<script lang="ts">
  import { SudoDevicesPage } from "#lib/features/sudo/devices";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();
</script>

<SudoDevicesPage canAdmin={shell.can("admin")} />
