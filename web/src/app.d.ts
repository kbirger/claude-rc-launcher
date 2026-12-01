// See https://svelte.dev/docs/kit/types#app.d.ts
/// <reference types="unplugin-icons/types/svelte" />
import type { PageWidth } from "$lib/shell/width";

declare global {
  namespace App {
    interface PageData {
      // Set by a page that wants the wide column. See `columnClass` in `$lib/shell/width`.
      width?: PageWidth;
    }
  }
}

export {};
