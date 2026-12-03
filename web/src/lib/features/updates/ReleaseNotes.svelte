<script lang="ts">
  import LinesSkeleton from "#lib/components/LinesSkeleton.svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import NotesList from "./NotesList.svelte";
  import { releaseNotesQuery } from "./queries";
  import { notesRange, releasePageUrl } from "./releasenotes";
  import type { UpdateEntry } from "./api";

  let { entry }: { entry: UpdateEntry } = $props();

  const range = $derived(notesRange(entry));
  // A failed or running entry has no range, so the query stays off and the section shows nothing.
  const query = createQuery(() => ({
    ...releaseNotesQuery(range?.from ?? "", range?.to ?? ""),
    enabled: range !== undefined,
  }));
  const ready = $derived(query.data?.complete ? query.data.releases : undefined);
  // A complete answer with no releases has nothing to show (a version that could not be read, a dev build), so it gets the same line and link.
  const unavailable = $derived(
    query.isError || (query.data !== undefined && (!query.data.complete || query.data.releases.length === 0)),
  );
</script>

{#if range}
  {#if unavailable}
    <section class="mt-3 grid gap-1">
      <h3 class="font-heading text-sm font-semibold">What changed</h3>
      <p class="text-xs text-muted-foreground">
        The notes are not available. <a
          class="text-primary underline-offset-4 hover:underline"
          href={releasePageUrl(range.to)}
          target="_blank"
          rel="noreferrer external"
        >
          Open the release page.
        </a>
      </p>
    </section>
  {:else if query.isPending}
    <section class="mt-3 grid gap-1">
      <h3 class="font-heading text-sm font-semibold">What changed</h3>
      <LinesSkeleton label="Loading the release notes..." />
    </section>
  {:else if ready}
    <section class="mt-3 grid gap-3">
      <h3 class="font-heading text-sm font-semibold">What changed</h3>
      <NotesList releases={ready} />
    </section>
  {/if}
{/if}
