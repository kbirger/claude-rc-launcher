<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import InstanceLogs from "./InstanceLogs.svelte";

  // The logs of one instance. Full screen on a phone, centered and 48rem wide on a larger screen (the pattern of NewDialog).
  // The content mounts on each open, so each open reads the logs again.
  let { open = $bindable(), host, id, name }: { open: boolean; host: string; id: string; name: string } = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class="flex h-dvh max-w-full flex-col gap-3 overflow-hidden rounded-none bg-background p-4 sm:h-auto sm:max-h-[80vh] sm:max-w-3xl sm:rounded-xl"
  >
    <div class="flex items-center justify-between gap-3">
      <Dialog.Title class="font-heading min-w-0 text-lg [overflow-wrap:anywhere]">Logs of {name}</Dialog.Title>
      <Button variant="outline" size="touch" onclick={() => (open = false)}>Close</Button>
    </div>
    <Dialog.Description class="sr-only">The last lines of the journal of this instance.</Dialog.Description>
    <InstanceLogs {host} {id} />
  </Dialog.Content>
</Dialog.Root>
