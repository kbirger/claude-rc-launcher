<script lang="ts">
  // Test helper: the test changes the props of the dialog.
  import ProcessTreeDialog from "./ProcessTreeDialog.svelte";

  let session = $state("s1");
  let open = $state(true);

  export function setSession(value: string) {
    session = value;
  }
  export function setOpen(value: boolean) {
    open = value;
  }
</script>

<ProcessTreeDialog host="h" instance="i" {session} bind:open />
