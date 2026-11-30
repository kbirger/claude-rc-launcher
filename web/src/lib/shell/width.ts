// The column that holds the banners and the page. A page asks for the wide column through its page data (`width`).
// Both class strings stay whole in this file, so that Tailwind finds them.
export type PageWidth = "wide";

const NARROW =
  "mx-auto flex max-w-[720px] flex-col gap-3 px-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(6.5rem+env(safe-area-inset-bottom))]";
const WIDE =
  "mx-auto flex max-w-[96rem] flex-col gap-3 px-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(6.5rem+env(safe-area-inset-bottom))]";

export function columnClass(width: PageWidth | undefined): string {
  return width === "wide" ? WIDE : NARROW;
}
