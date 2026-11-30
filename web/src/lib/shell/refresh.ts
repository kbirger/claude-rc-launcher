import type { QueryClient } from "@tanstack/svelte-query";

// Marks the data on screen as stale and refetches the active queries. "me" never changes, so it stays out.
// Pull to refresh and the Refresh button both call this.
export function refreshScreen(client: QueryClient): Promise<void> {
  return client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "me" });
}

/**
 * The shortest time that a refresh shows as busy. A refetch on a fast connection can settle in a few milliseconds.
 * Without a minimum, the spinner would appear and vanish at once, and the refresh would look as if it did nothing.
 * This is not a guess at how long the queries take: refreshScreen already resolves when they settle.
 */
export const MIN_REFRESH_MS = 400;

/** Refreshes the data on screen and resolves when the queries settle, but never before MIN_REFRESH_MS. */
export async function refreshWithMinimum(client: QueryClient): Promise<void> {
  await Promise.all([refreshScreen(client), new Promise((resolve) => setTimeout(resolve, MIN_REFRESH_MS))]);
}
