<script lang="ts">
  import FormattedText from "../sessions/FormattedText.svelte";
  import type { SafeHtml } from "../sessions/sanitize";
  import type { ReleaseNote } from "./api";

  let { releases }: { releases: ReleaseNote[] } = $props();

  // The release text is untrusted. It only reaches the page through renderMarkdown and FormattedText. The markdown chunk loads when the first body needs it.
  // `undefined` means that the guard refused the body, so it shows as plain text. `null` means that it is not rendered yet.
  let rendered = $state<Record<string, SafeHtml | undefined | null>>({});
  $effect(() => {
    const todo = releases.filter((release) => release.body.trim() && !(release.version in rendered));
    if (todo.length === 0) return undefined;
    let live = true;
    import("../sessions/markdown").then(
      ({ renderMarkdown }) => {
        if (!live) return;
        const next = { ...rendered };

        // One body that cannot be rendered falls back to plain text. The others still render.
        for (const release of todo) {
          try {
            next[release.version] = renderMarkdown(release.body);
          } catch {
            next[release.version] = undefined;
          }
        }

        rendered = next;
      },
      () => {
        // The chunk did not load (offline, or a stale chunk after a hub update): every body shows as plain text.
        if (!live) return;
        const next = { ...rendered };
        for (const release of todo) next[release.version] = undefined;
        rendered = next;
      },
    );

    return () => {
      live = false;
    };
  });
  const date = (iso: string): string => (Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleDateString());
</script>

{#each releases as release (release.version)}
  <div data-release={release.version} class="grid gap-1">
    <h4 class="font-heading text-sm font-semibold">
      {release.version}
      <time class="font-normal text-muted-foreground" datetime={release.publishedAt}>
        {date(release.publishedAt)}
      </time>
    </h4>
    {#if !release.body.trim()}
      <p class="text-xs text-muted-foreground">No notes.</p>
    {:else if release.version in rendered && rendered[release.version]}
      <FormattedText html={rendered[release.version]!} />
    {:else if !(release.version in rendered)}
      <!-- The dialog waits for this to go before it counts the steps as seen. -->
      <span data-unrendered hidden></span>
    {:else}
      <pre class="text-xs break-all whitespace-pre-wrap">{release.body}</pre>
    {/if}
  </div>
{/each}
