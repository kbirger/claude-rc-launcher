import type { QueryClient } from "@tanstack/svelte-query";

// Marks the data on screen as stale and refetches the active queries. "me" never changes, so it stays out.
// Pull to refresh and the Refresh button both call this.
export function refreshScreen(client: QueryClient): Promise<void> {
  return client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "me" });
}
