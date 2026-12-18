<script lang="ts">
  import { resolve } from "$app/paths";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { onMount } from "svelte";
  import { appShell } from "../../shared/appshell";

  // Inside the app shell the web view has no passkeys: the phone approves with its own key instead. A step that needs a
  // passkey runs in a Chrome tab that the app opens, logged in for that step (spec 2026-12-16, decision 6). The page
  // reloads its data when the tab comes back.
  let { path }: { path: string } = $props();

  const shell = appShell();
  const client = useQueryClient();
  let busy = $state(false);
  let note = $state("");
  /** Whether this phone has joined the vault; undefined until the app answers. */
  let joined: boolean | undefined = $state();

  onMount(() => {
    shell
      ?.phone()
      .then((phone) => (joined = phone?.joined === true))
      .catch(() => (joined = false));
  });

  async function openStep() {
    if (!shell) return;
    busy = true;
    note = "";

    try {
      const result = await shell.browserStep(path);
      if (result === "failed") note = "The step in Chrome did not finish.";
    } catch (error) {
      note = error instanceof Error ? error.message : "The app could not open Chrome.";
    } finally {
      busy = false;
      await client.invalidateQueries();
    }
  }
</script>

{#if shell && joined !== undefined}
  <Alert.Root class="mb-3" role="status" data-passkey-step>
    <Alert.Description class="flex flex-wrap items-center justify-between gap-3 text-foreground">
      {#if joined}
        <span data-joined>
          This phone already approves SSH sign-ins with its own built-in key, so you don't need a passkey here. To add a
          passkey for a browser, open SSH access in Chrome.
        </span>
      {:else}
        <span data-not-joined>
          In the app, this phone approves SSH sign-ins with its own built-in key instead of a passkey. Set it up on the
          <a class="underline" href={resolve("/settings/phone-app")}>This phone</a> page. To add a passkey for a browser,
          open SSH access in Chrome.
        </span>
      {/if}
      <Button variant="outline" size="touch" disabled={busy} onclick={openStep}>Open in Chrome</Button>
    </Alert.Description>
    {#if note}<Alert.Description class="text-destructive">{note}</Alert.Description>{/if}
  </Alert.Root>
{/if}
