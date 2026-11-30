import type { PageLoad } from "./$types";

// The page is always wide. In the narrow mode the page puts a single session in a column of its own.
export const load: PageLoad = () => ({ width: "wide" as const });
