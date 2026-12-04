<script lang="ts">
  import { SshPage } from "#lib/features/ssh";
  import { sudoResult } from "#lib/features/sudo";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();

  const target = $derived(page.url.searchParams.get("target"));
  const provisioner = $derived(page.url.searchParams.get("provisioner") === "1");
  // `?sudo=<code>`: the hub's sudo callback sent the browser back here with the result of the approval.
  const sudo = $derived(sudoResult(page.url.searchParams.get("sudo")));
</script>

<!-- Closing the wizard drops `?target=`, so that the link of a draft target opens it again. -->
<SshPage
  {target}
  {provisioner}
  canAdmin={shell.can("admin")}
  onclose={() => target && goto(resolve("/ssh"), { replaceState: true })}
  sudoResult={sudo}
  ondismisssudo={() => goto(resolve("/ssh"), { replaceState: true })}
/>
