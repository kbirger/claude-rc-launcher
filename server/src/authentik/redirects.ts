export interface Redirect {
  matching_mode: "strict" | "regex";
  url: string;
}

/** Older authentik versions take the redirects as one string, with one address on each line. */
export const redirectsAsText = (want: Redirect[]): string => want.map((redirect) => redirect.url).join("\n");

/** Newer authentik versions take a list of redirects. Older versions take one string. */
export const sameRedirects = (have: unknown, want: Redirect[]): boolean => {
  if (!Array.isArray(have)) return have === redirectsAsText(want);
  const list = have as (Partial<Redirect> | undefined)[];
  return (
    list.length === want.length &&
    want.every(
      (redirect, index) => list[index]?.matching_mode === redirect.matching_mode && list[index]?.url === redirect.url,
    )
  );
};
