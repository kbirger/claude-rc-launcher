import type { PageLoad } from "./$types";

// A list of cards: the page uses the wide column.
export const load: PageLoad = () => ({ width: "wide" as const });
