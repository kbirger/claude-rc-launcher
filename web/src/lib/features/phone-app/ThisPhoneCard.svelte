<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { resolve } from "$app/paths";
  import type { AppShell } from "../../shared/appshell";
  import { ThisPhoneModel } from "./thisphone.svelte";

  // Inside the app shell, the Phone app page is about this phone: whether it approves SSH requests, its
  // notifications, and the app's login. The app does each step itself; the page only asks and shows the state.
  let { shell }: { shell: Pick<AppShell, "phone" | "push" | "join" | "leave" | "logout" | "sudoEnroll"> } = $props();

  // The bridge client does not change while the page is open.
  // svelte-ignore state_referenced_locally
  const model = new ThisPhoneModel(shell);
  const uid = $props.id();

  $effect(() => {
    void model.load();
  });
</script>

<Card.Root data-this-phone>
  <Card.Header>
    <Card.Title>This phone</Card.Title>
    <Card.Description>The app approves requests with a key that never leaves this phone.</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4">
    {#if model.problem}
      <Alert.Root variant="destructive" role="alert">
        <Alert.Description>{model.problem}</Alert.Description>
      </Alert.Root>
    {/if}
    {#if model.status}
      {@const status = model.status}
      <p class="text-sm" data-phone-joined={status.joined}>
        {#if status.joined}
          This phone approves SSH requests. Its key is {model.keyText}.
        {:else}
          This phone does not approve SSH requests yet. Join it, then confirm it in SSH access, under Unlock methods,
          with the code that the phone shows.
        {/if}
      </p>
      {#if status.sudoPending !== undefined}
        <div class="grid gap-2 text-sm" data-phone-sudo>
          {#if status.sudoSigner}
            <p>This phone approves sudo commands too, with the same key.</p>
          {:else if status.sudoPending || model.enrolled}
            <p>
              Adding this phone as a sudo device waits for approval on the
              <a class="underline" href={resolve("/access")}>Access requests</a> page, by authentik or a phone that already
              approves sudo.
            </p>
            {#if model.enrolled}
              <p>Check that the approval shows this fingerprint:</p>
              <p data-fingerprint class="font-mono text-2xl font-bold tracking-wide">{model.enrolled.fingerprint}</p>
            {/if}
          {:else if status.kid}
            <p>
              This phone can also approve sudo commands. Adding it needs one approval by authentik or a phone that
              already approves sudo.
            </p>
            <div>
              <Button variant="outline" size="touch" disabled={model.busy} onclick={model.addSudo}>
                Approve sudo with this phone
              </Button>
            </div>
          {:else}
            <p class="text-muted-foreground">Join first. Then this phone can also approve sudo commands.</p>
          {/if}
        </div>
      {/if}
      <div class="flex items-center gap-3">
        <Switch
          id="{uid}-push"
          bind:checked={() => status.push, (on) => void model.setPush(on)}
          disabled={model.busy}
        />
        <Label for="{uid}-push">Notifications for requests</Label>
      </div>
      <div class="flex flex-wrap gap-2">
        {#if status.joined}
          <Button variant="outline" size="touch" disabled={model.busy} onclick={model.leave}>Leave</Button>
        {:else}
          <Button size="touch" disabled={model.busy} onclick={model.join}>Join</Button>
        {/if}
        <Button variant="outline" size="touch" disabled={model.busy} onclick={() => void model.logout()}>
          Log out of the app
        </Button>
      </div>
    {:else if !model.problem}
      <p class="text-sm text-muted-foreground">Asking the app...</p>
    {/if}
  </Card.Content>
</Card.Root>
