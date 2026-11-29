<script lang="ts">
  import Code from "@tabler/icons-svelte/icons/code";
  import Server from "@tabler/icons-svelte/icons/server";
  import Stack2 from "@tabler/icons-svelte/icons/stack-2";
  import Terminal2 from "@tabler/icons-svelte/icons/terminal-2";
  import type { Session } from "./api";
  import { originLabel } from "./format";

  // The icon of how a session started. Nothing shows for a node that sends no origin.
  // `decorative`: the word shows next to the icon, so a screen reader skips the icon and reads the word once.
  let {
    origin,
    size = 16,
    decorative = false,
  }: { origin?: Session["origin"]; size?: number; decorative?: boolean } = $props();
  const label = $derived(originLabel(origin));
  const Icon = $derived(
    origin === "server" ? Server : origin === "background" ? Stack2 : origin === "terminal" ? Terminal2 : Code,
  );
</script>

{#if label && decorative}
  <span class="mr-1.5 inline-block align-text-bottom text-muted-foreground" aria-hidden="true">
    <Icon {size} aria-hidden="true" />
  </span>
{:else if label}
  <span class="mr-1.5 inline-block align-text-bottom text-muted-foreground" role="img" aria-label={label} title={label}>
    <Icon {size} aria-hidden="true" />
  </span>
{/if}
