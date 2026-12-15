<script lang="ts">
  import { PhoneAppCard } from "#lib/features/phone-app";
  import { page } from "$app/state";
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Phone app</h2>
<PhoneAppCard hubUrl={page.url.origin} />
