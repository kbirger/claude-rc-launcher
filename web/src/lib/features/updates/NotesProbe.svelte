<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import type { ReleaseNotes } from "./api";
  import { releaseNotesQuery } from "./queries";
  import type { Range } from "./updategate";

  // Reads the release notes of one pending update and reports them to the parent. It draws nothing.
  // Do not replace the probes with createQueries: it adds queries to the cache while Svelte computes a derived value,
  // and the refresh bar of the shell then throws state_unsafe_mutation.
  let { range, onresult }: { range: Range; onresult: (result: { data?: ReleaseNotes; isError: boolean }) => void } =
    $props();

  const query = createQuery(() => ({
    ...releaseNotesQuery(range.from, range.to),
    // A heading that is added to a published release must reach an open page.
    staleTime: 60_000,
  }));
  $effect(() => {
    // A refetch of a failed query reads as pending again. It stays an error here, so that an open dialog does not close
    // when the user comes back from the release page.
    const result = { data: query.data, isError: query.isError || (!query.data && query.errorUpdatedAt > 0) };
    onresult(result);
  });
</script>
