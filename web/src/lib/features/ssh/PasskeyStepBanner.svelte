<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { appShell } from "../../shared/appshell";

  // Inside the app shell the web view has no passkeys. A step that needs one runs in a Chrome tab that the app opens,
  // logged in for that step (spec 2026-12-16, decision 6). The page reloads its data when the tab comes back.
  let { path }: { path: string } = $props();

  const shell = appShell();
  const client = useQueryClient();
  let busy = $state(false);
  let note = $state("");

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

{#if shell}
  <Alert.Root class="mb-3" role="status" data-passkey-step>
    <Alert.Description class="flex flex-wrap items-center justify-between gap-3 text-foreground">
      <span>Passkeys do not work inside the app. For a step that needs one, open this page in Chrome.</span>
      <Button variant="outline" size="touch" disabled={busy} onclick={openStep}>Open in Chrome</Button>
    </Alert.Description>
    {#if note}<Alert.Description class="text-destructive">{note}</Alert.Description>{/if}
  </Alert.Root>
{/if}
