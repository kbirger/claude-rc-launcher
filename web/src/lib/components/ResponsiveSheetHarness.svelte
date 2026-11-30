<script lang="ts">
  // Test helper: an open sheet with the shared responsive content.
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import ResponsiveSheetContent from "./ResponsiveSheetContent.svelte";
</script>

<Sheet.Root open={true}>
  <ResponsiveSheetContent>
    <Sheet.Title>Panel</Sheet.Title>
    <p>Body</p>
  </ResponsiveSheetContent>
</Sheet.Root>
