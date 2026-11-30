import { MediaQuery } from "svelte/reactivity";

// A reactive media query. Pass the query without parentheses, as `MediaQuery` wants it: "min-width: 640px".
// Where `matchMedia` does not exist (the jsdom tests), the query reads as false.
export function mediaQuery(query: string): { readonly current: boolean } {
  if (typeof globalThis.matchMedia === "function") return new MediaQuery(query);
  return { current: false };
}
