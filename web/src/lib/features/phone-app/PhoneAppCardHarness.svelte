<script lang="ts">
  // Test helper: the view under test.
  import PhoneAppCard from "./PhoneAppCard.svelte";

  let { hubUrl }: { hubUrl: string } = $props();
</script>

<PhoneAppCard {hubUrl} />
