<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { createMutation } from "@tanstack/svelte-query";
  import { sendTest } from "./api";
  import { testText } from "./testmessage";

  // Asks the hub for a test notification on every device of this user, so that a person can check that they arrive
  // without waiting for a real request. The hub cannot see whether a device shows it, and the text says so.
  const test = createMutation(() => ({ mutationFn: sendTest }));
</script>

<div class="grid gap-2" data-test-notification>
  <div>
    <Button variant="outline" size="touch" disabled={test.isPending} onclick={() => test.mutate()}>
      Send a test notification
    </Button>
  </div>
  {#if test.isError}
    <p role="alert" class="text-sm text-destructive">{test.error.message}</p>
  {:else if test.data}
    <p role="status" class="text-sm text-muted-foreground">{testText(test.data)}</p>
  {/if}
</div>
