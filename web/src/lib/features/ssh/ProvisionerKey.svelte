<script lang="ts">
  import LinesSkeleton from "#lib/components/LinesSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import ResponsiveSheetContent from "#lib/components/ResponsiveSheetContent.svelte";
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { createProvisionerKeyModel } from "./provisioner.svelte";

  // The card of the link `/settings/ssh?target=<id>&provisioner=1`. The CLI cannot tap a passkey, so the owner makes the
  // provisioner key here. The command waits for the key and goes on by itself. Mount it fresh for each use.
  let { targetId, onclose }: { targetId: string; onclose: () => void } = $props();

  const model = createProvisionerKeyModel({ client: useQueryClient(), targetId: untrack(() => targetId) });
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
  const EXISTS = "The hub already holds a provisioner key for this target.";
</script>

<Sheet.Root
  open={true}
  onOpenChange={(value) => {
    if (!value && !model.busy) onclose();
  }}
>
  <ResponsiveSheetContent>
    <Sheet.Header>
      <Sheet.Title>Make the provisioner key</Sheet.Title>
      <Sheet.Description class="text-xs {wrap}">Target {targetId}</Sheet.Description>
    </Sheet.Header>
    <div class="grid min-w-0 gap-3 px-4" data-provisioner-key>
      {#if model.loading}
        <LinesSkeleton label="Loading the target..." />
      {:else if model.failed}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.loadProblem}</Alert.Description>
        </Alert.Root>
      {:else if !model.eligible}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.refusal}</Alert.Description>
        </Alert.Root>
      {:else if model.finished}
        <Alert.Root role="status">
          <Alert.Description class="{wrap} grid gap-1">
            <span class="font-semibold">
              {model.existing ? EXISTS : "The provisioner key is made."}
            </span>
            {#if model.fingerprint}<span class="font-mono text-xs">{model.fingerprint}</span>{/if}
            <span>Go back to the command on your own machine. It goes on by itself and installs the key.</span>
          </Alert.Description>
        </Alert.Root>
      {:else}
        <p class="text-sm">
          The hub makes a second key for {targetId}. It changes the key line on the machine later, and only after you
          approve each change. The hub locks it in the vault with the other keys.
        </p>
      {/if}
      {#if model.problem}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.problem} Try again, or close this card.</Alert.Description>
        </Alert.Root>
      {/if}
    </div>
    <Sheet.Footer class="px-4">
      {#if model.eligible && !model.finished}
        <Button type="button" size="touch" disabled={model.busy} onclick={model.submit}>
          {model.busy ? "Working..." : "Make the key"}
        </Button>
      {/if}
      <Button type="button" variant="outline" size="touch" disabled={model.busy} onclick={onclose}>
        {model.finished ? "Close" : "Cancel"}
      </Button>
    </Sheet.Footer>
  </ResponsiveSheetContent>
</Sheet.Root>
