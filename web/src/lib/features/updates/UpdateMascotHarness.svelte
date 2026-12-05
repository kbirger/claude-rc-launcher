<script lang="ts">
  import UpdateMascot from "./UpdateMascot.svelte";

  // Test support: lets a test change the props of the mascot after it is mounted.
  let props = $state({ active: false, celebrate: false, failed: false });

  export function set(next: Partial<typeof props>) {
    Object.assign(props, next);
  }
</script>

<UpdateMascot {...props} />
