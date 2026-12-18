<script lang="ts">
  import { AccessPage, sudoLinkOf } from "#lib/features/access";
  import { sudoResult } from "#lib/features/sudo";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();

  // `?sudo=<code>`: the hub's sudo callback sent the browser back here with the result of the approval.
  const sudo = $derived(sudoResult(page.url.searchParams.get("sudo")));
  // `?grant=<id>`: a tap on the notification of an SSH request. The approval opens, then the link goes, so that a
  // reload does not open it again.
  const grantId = $derived(page.url.searchParams.get("grant") ?? undefined);
  // `?sudo-request=<id>` or `?change=<id>`: Approve on the app's notification of a sudo request or a device change.
  const sudoLink = $derived(sudoLinkOf(page.url.searchParams));
</script>

<AccessPage
  canAdmin={shell.can("admin")}
  sudoResult={sudo}
  ondismisssudo={() => goto(resolve("/access"), { replaceState: true })}
  {grantId}
  ongrantread={() => goto(resolve("/access"), { replaceState: true })}
  {sudoLink}
  onsudolinkread={() => goto(resolve("/access"), { replaceState: true })}
/>
