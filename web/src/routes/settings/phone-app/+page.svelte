<script lang="ts">
  import { PhoneAppCard, ThisPhoneCard } from "#lib/features/phone-app";
  import { appShell } from "#lib/shared/appshell";
  import { getShell } from "#lib/shell/context";
  import { page } from "$app/state";

  // Inside the app shell this page is about the phone itself. In a browser it shows how to get the app.
  const shell = appShell();
  const user = getShell();
</script>

<h2 class="font-heading mb-3 text-lg font-bold">{shell ? "This phone" : "Phone app"}</h2>
{#if shell}
  <ThisPhoneCard {shell} canAdmin={user.can("admin")} />
{:else}
  <PhoneAppCard hubUrl={page.url.origin} />
{/if}
