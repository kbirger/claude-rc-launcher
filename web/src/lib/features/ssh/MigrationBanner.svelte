<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { onDestroy } from "svelte";
  import type { SshStatus } from "./api";
  import { createMigrationModel, type MigrationProof } from "./migration.svelte";
  import { PASSPHRASE_NAME } from "./passphrase";
  import UsernameHint from "./UsernameHint.svelte";

  // A hub that keeps its keys in `keys.json` shows this until the owner moves them to the vault. Until then the hub
  // opens the keys for grants but makes no new key.
  let { status }: { status: SshStatus } = $props();

  const model = createMigrationModel({ client: useQueryClient(), status: () => status });
  const uid = $props.id();
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
  const pickProof = (value: string) => {
    if (value === "unlock" || value === "code") model.proof = value as MigrationProof;
  };

  onDestroy(model.cancel);
</script>

<Alert.Root class="mt-3" role="status" data-migration-banner>
  <Alert.Description class="grid min-w-0 gap-3">
    {#if model.step === "intro"}
      <span class={wrap}>
        Move the SSH keys to the vault. Then every key opens with one tap, you can add more passkeys, and new targets
        can get keys again.
      </span>
      <span><Button size="touch" onclick={model.open}>Move the keys</Button></span>
    {:else if model.step === "form"}
      <RadioGroup.Root
        class="grid gap-2"
        aria-label="How to open the old keys"
        disabled={model.busy}
        bind:value={() => model.proof, pickProof}
      >
        <Label class="flex min-h-11 items-start gap-3 rounded-lg border p-3">
          <RadioGroup.Item value="unlock" class="mt-1" />
          <span class="grid gap-0.5">
            <span class="font-medium">{model.method === "prf" ? "My passkey" : "My passphrase"}</span>
            {#if model.method === "prf"}
              <span class="text-xs font-normal text-muted-foreground">One tap for each key, and one more.</span>
            {/if}
          </span>
        </Label>
        <Label class="flex min-h-11 items-start gap-3 rounded-lg border p-3">
          <RadioGroup.Item value="code" class="mt-1" />
          <span class="grid gap-0.5">
            <span class="font-medium">The recovery code</span>
            <span class="text-xs font-normal text-muted-foreground">Opens every key at once.</span>
          </span>
        </Label>
      </RadioGroup.Root>
      {#if model.proof === "code"}
        <div class="grid gap-1">
          <Label for="{uid}-code">Recovery code</Label>
          <Input
            id="{uid}-code"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            class="h-11 font-mono"
            disabled={model.busy}
            bind:value={model.code}
          />
        </div>
      {/if}
      {#if model.method === "passphrase"}
        {#if model.proof === "unlock"}
          <div class="grid gap-1">
            <Label for="{uid}-pass">Passphrase</Label>
            <UsernameHint />
            <Input
              id="{uid}-pass"
              name={PASSPHRASE_NAME}
              type="password"
              class="h-11"
              autocomplete="current-password"
              disabled={model.busy}
              bind:value={model.passphrase}
            />
          </div>
        {/if}
        <div class="grid gap-1">
          <Label for="{uid}-new">New passphrase{model.proof === "unlock" ? " (empty keeps the old one)" : ""}</Label>
          <Input
            id="{uid}-new"
            type="password"
            class="h-11"
            autocomplete="new-password"
            disabled={model.busy}
            bind:value={model.newPassphrase}
          />
          <p class="text-xs text-muted-foreground">The vault needs a passphrase of at least 12 characters.</p>
        </div>
      {/if}
      <div class="flex flex-wrap gap-2">
        <Button size="touch" disabled={model.busy} onclick={model.start}>
          {model.busy ? "Working..." : "Continue"}
        </Button>
        <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
      </div>
    {:else if model.step === "taps"}
      <span>Tap {model.taps.done + 1} of {model.taps.total}: the passkey opens one old key each time.</span>
      <div class="flex flex-wrap gap-2">
        <Button size="touch" disabled={model.busy} onclick={model.tap}>
          {model.busy ? "Working..." : "Tap the passkey"}
        </Button>
        <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
      </div>
    {:else if model.step === "last-tap"}
      <span>One more tap makes the passkey the first unlock method of the vault and moves the keys.</span>
      <div class="flex flex-wrap gap-2">
        <Button size="touch" disabled={model.busy} onclick={model.finish}>
          {model.busy ? "Working..." : "Move the keys"}
        </Button>
        <Button variant="outline" size="touch" disabled={model.busy} onclick={model.cancel}>Cancel</Button>
      </div>
    {:else}
      <span>The keys are in the vault.</span>
    {/if}
    {#if model.problem}
      <span class="text-destructive {wrap}" role="alert">{model.problem}</span>
    {/if}
  </Alert.Description>
</Alert.Root>
