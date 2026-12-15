<script lang="ts">
  import ResponsiveSheetContent from "#lib/components/ResponsiveSheetContent.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { createAddDeviceModel } from "./devices.svelte";

  // The owner pastes the public key of a phone. The fingerprint shows in large type before anything is sent, so that
  // the owner compares it with the one the phone shows. Mount it fresh for each add.
  let { onclose }: { onclose: () => void } = $props();

  const model = createAddDeviceModel({ client: useQueryClient(), onadded: () => onclose() });
  const uid = $props.id();
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
</script>

<Sheet.Root
  open={true}
  onOpenChange={(value) => {
    if (!value && !model.busy) onclose();
  }}
>
  <ResponsiveSheetContent>
    <Sheet.Header>
      <Sheet.Title>Add a sudo device</Sheet.Title>
      <Sheet.Description>
        Paste the public key of the phone. Another trusted device approves the change before any node takes it.
      </Sheet.Description>
    </Sheet.Header>
    <div class="grid min-w-0 gap-3 px-4">
      <div class="grid gap-1">
        <Label for="{uid}-name">Name</Label>
        <Input id="{uid}-name" name="device-name" class="h-11" autocomplete="off" bind:value={model.name} />
      </div>
      <div class="grid gap-1">
        <Label for="{uid}-key">Public key (JWK)</Label>
        <Textarea
          id="{uid}-key"
          name="device-key"
          class="min-h-28 font-mono text-xs"
          spellcheck={false}
          autocapitalize="off"
          bind:value={model.keyText}
        />
      </div>
      {#if model.keyError}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.keyError}</Alert.Description>
        </Alert.Root>
      {/if}
      {#if model.shortFingerprint}
        <div class="grid gap-1">
          <span class="text-sm text-muted-foreground">Fingerprint: it must match the phone</span>
          <p data-fingerprint class="font-mono text-3xl font-bold tracking-wide">{model.shortFingerprint}</p>
        </div>
      {/if}
      {#if model.problem}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.problem}</Alert.Description>
        </Alert.Root>
      {/if}
    </div>
    <Sheet.Footer class="px-4">
      <Button type="button" size="touch" disabled={!model.ready || model.busy} onclick={() => model.send()}>
        {model.busy ? "Sending..." : "Send for approval"}
      </Button>
      <Button type="button" variant="outline" size="touch" disabled={model.busy} onclick={onclose}>Cancel</Button>
    </Sheet.Footer>
  </ResponsiveSheetContent>
</Sheet.Root>
