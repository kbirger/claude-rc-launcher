<script lang="ts">
  import { highlightShell } from "../shellhighlight";

  // A short piece of code, like a code fence in Markdown. `shell` adds colors. Until they load, or when the load fails, the text is plain.
  let { code, shell = false }: { code: string; shell?: boolean } = $props();

  const pieces = $derived(shell ? highlightShell(code) : undefined);
</script>

{#snippet plain()}{code}{/snippet}

<pre
  class="code-block max-h-48 min-w-0 overflow-y-auto rounded-lg border bg-card p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"><code
    >{#if pieces}{#await pieces}{@render plain()}{:then list}{#each list as piece, index (index)}<span class={piece.cls}
            >{piece.text}</span
          >{/each}{:catch}{@render plain()}{/await}{:else}{@render plain()}{/if}</code
  ></pre>

<style>
  /* The same token colors as the file preview (sessions/codetheme.ts). */
  .code-block :global(:is(.tok-keyword, .tok-atom, .tok-bool)) {
    color: var(--primary);
  }
  .code-block :global(.tok-string) {
    color: var(--ok);
  }
  .code-block :global(:is(.tok-number, .tok-propertyName, .tok-variableName)) {
    color: color-mix(in srgb, var(--warn) 80%, var(--foreground));
  }
  .code-block :global(.tok-comment) {
    color: var(--muted-foreground);
    font-style: italic;
  }
  .code-block :global(:is(.tok-meta, .tok-invalid)) {
    color: var(--destructive);
  }
</style>
