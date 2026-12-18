<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Item from "#lib/components/ui/item/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import type { SshStatus } from "./api";
  import CheckPasskey from "./CheckPasskey.svelte";
  import { PASSPHRASE_NAME } from "./passphrase";
  import { SLOT_TYPE_LABEL } from "./unlock";
  import { createUnlockMethodsModel } from "./unlockmethods.svelte";
  import UsernameHint from "./UsernameHint.svelte";

  // The unlock methods of the vault: each passkey and the passphrase open every key. The model holds the steps and the
  // secrets of a change.
  let { status, busy = false }: { status: SshStatus; busy?: boolean } = $props();

  const model = createUnlockMethodsModel({ client: useQueryClient(), status: () => status });
  const uid = $props.id();
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
  const step = $derived(model.step);
  const ways = $derived(model.confirmWays);
  const when = (iso: string | undefined) => (iso ? new Date(iso).toLocaleDateString() : "never");
</script>

{#snippet confirmField()}
  {#if ways.passkey}
    <p class="text-sm text-muted-foreground">
      {ways.passphrase
        ? "To confirm with a passkey, leave the passphrase empty and press the button below. Or type the passphrase."
        : "Confirm with a passkey that you have now."}
    </p>
  {/if}
  {#if ways.passphrase}
    <div class="grid gap-1">
      <Label for="{uid}-pass">Passphrase</Label>
      <UsernameHint />
      <Input
        id="{uid}-pass"
        name={PASSPHRASE_NAME}
        type="password"
        class="h-11"
        autocomplete="current-password"
        autocapitalize="off"
        spellcheck={false}
        disabled={model.busy}
        bind:value={model.passphrase}
      />
    </div>
  {/if}
{/snippet}

<div class="grid gap-3" data-unlock-methods>
  <p class="text-muted-foreground">
    Each passkey, the passphrase and each phone app open every key. Add a passkey on each phone or security key that you
    use, so the loss of one device does not need the recovery code.
  </p>
  <Item.Group class="gap-0 divide-y rounded-lg border">
    {#each model.slots as slot (slot.id)}
      <Item.Root class="flex-wrap" data-slot-row={slot.id}>
        <Item.Content class="min-w-0 flex-1">
          <Item.Title class={wrap}>{slot.name}</Item.Title>
          <Item.Description>
            {SLOT_TYPE_LABEL[slot.type]}, added {when(slot.addedAt)}, last used {when(slot.lastUsedAt)}
          </Item.Description>
          {#if slot.type === "prf" && slot.credentialId}
            <CheckPasskey credentialId={slot.credentialId} busy={busy || model.busy} />
          {/if}
        </Item.Content>
        <Item.Actions>
          <Button
            variant="outline"
            size="touch"
            aria-label="Remove {slot.name}"
            disabled={model.busy || !model.canRemove(slot) || step.kind !== "list"}
            onclick={() => model.startRemove(slot)}
          >
            Remove
          </Button>
        </Item.Actions>
      </Item.Root>
    {/each}
    {#each model.phones as phone (phone.id)}
      <Item.Root class="flex-wrap" data-phone-row={phone.id}>
        <Item.Content class="min-w-0 flex-1">
          <Item.Title class={wrap}>{phone.name}</Item.Title>
          <Item.Description>Phone app, waits to join. Code {phone.code}</Item.Description>
        </Item.Content>
        <Item.Actions>
          <Button
            size="touch"
            aria-label="Confirm {phone.name}"
            disabled={model.busy || step.kind !== "list"}
            onclick={() => model.startConfirmPhone(phone)}
          >
            Confirm
          </Button>
        </Item.Actions>
      </Item.Root>
    {/each}
  </Item.Group>

  {#if step.kind === "list"}
    <div class="flex flex-wrap gap-2">
      <Button size="touch" disabled={model.busy || busy} onclick={model.startPasskey}>
        {model.busy ? "Working..." : "Add passkey"}
      </Button>
      {#if model.canAddPassphrase}
        <Button variant="outline" size="touch" disabled={model.busy} onclick={model.startPassphrase}>
          Add passphrase
        </Button>
      {/if}
    </div>
  {:else if step.kind === "test-passkey"}
    <p class="text-sm">Passkey created. Tap to test it.</p>
    <div class="flex flex-wrap gap-2">
      <Button size="touch" disabled={model.busy} onclick={model.testPasskey}>
        {model.busy ? "Working..." : "Test your passkey"}
      </Button>
      <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
    </div>
  {:else if step.kind === "confirm-add"}
    <p class="text-sm">The new passkey works. Now confirm with an unlock method that you have, to add it.</p>
    {@render confirmField()}
    <div class="flex flex-wrap gap-2">
      <Button size="touch" disabled={model.busy} onclick={model.confirmAdd}>
        {model.busy ? "Working..." : "Confirm"}
      </Button>
      <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
    </div>
  {:else if step.kind === "new-passphrase"}
    <div class="grid gap-1">
      <Label for="{uid}-new">New passphrase</Label>
      <Input
        id="{uid}-new"
        type="password"
        class="h-11"
        autocomplete="new-password"
        disabled={model.busy}
        bind:value={model.newPassphrase}
      />
      <Label for="{uid}-repeat">The passphrase again</Label>
      <Input
        id="{uid}-repeat"
        type="password"
        class="h-11"
        autocomplete="new-password"
        disabled={model.busy}
        bind:value={model.repeat}
      />
      <p class="text-xs text-muted-foreground">Use at least 12 characters. A passkey tap confirms it.</p>
    </div>
    <div class="flex flex-wrap gap-2">
      <Button size="touch" disabled={model.busy} onclick={model.addPassphrase}>
        {model.busy ? "Working..." : "Add passphrase"}
      </Button>
      <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
    </div>
  {:else if step.kind === "confirm-phone"}
    <p class="text-sm {wrap}">
      Check that {step.phone.name} shows the code <span class="font-mono font-medium">{step.phone.code}</span>. If it
      does, confirm with an unlock method that you have. The phone app then opens every key.
    </p>
    {@render confirmField()}
    <div class="flex flex-wrap gap-2">
      <Button size="touch" disabled={model.busy} onclick={model.confirmPhone}>
        {model.busy ? "Working..." : "Add the phone"}
      </Button>
      <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
    </div>
  {:else}
    <p class="text-sm {wrap}">Remove {step.slot.name}? Confirm with another unlock method.</p>
    {@render confirmField()}
    <div class="flex flex-wrap gap-2">
      <Button variant="destructive" size="touch" disabled={model.busy} onclick={model.confirmRemove}>
        {model.busy ? "Working..." : "Remove"}
      </Button>
      <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
    </div>
  {/if}
  {#if model.notice}
    <Alert.Root role="status">
      <Alert.Description class={wrap}>{model.notice}</Alert.Description>
    </Alert.Root>
  {/if}
  {#if model.problem}
    <Alert.Root variant="destructive" role="alert">
      <Alert.Description class={wrap}>{model.problem}</Alert.Description>
    </Alert.Root>
  {/if}
</div>
