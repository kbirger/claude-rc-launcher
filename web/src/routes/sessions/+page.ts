import type { PageLoad } from "./$types";

// The session list is wide. A single session keeps the narrow column until the list and the session show side by side.
export const load: PageLoad = ({ url }) => (url.searchParams.has("session") ? {} : { width: "wide" as const });
