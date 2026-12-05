<script lang="ts">
  // A read-only code viewer. CodeMirror builds only the lines in view, so a file of 512 KB opens at once. This file imports
  // CodeMirror only by import(), so the library stays out of every page that shows no code. If the editor cannot load
  // (for example the phone is offline), the text shows in a plain pre box. If only the language cannot load, the editor
  // shows without colors.
  import { onMount } from "svelte";
  import type { Editor } from "./editor";
  import { loadLanguage } from "./languages";
  import { SPECIAL_CHARS_NOTE, tooManySpecialChars } from "./specialchars";
  import { LANGUAGES, type LanguageId } from "./viewkind";

  type Props = { text: string; language?: LanguageId; wrap?: boolean; lineNumbers?: boolean };
  let { text, language, wrap = true, lineNumbers = false }: Props = $props();

  let host: HTMLDivElement | undefined = $state();
  let editor: Editor | undefined = $state.raw();
  let failed = $state(false);
  // True when a known language could not load. An id that is not a language is a mistake of the caller, not a failed load.
  let colorsFailed = $state(false);
  // True when the text has too many hidden or control characters to mark them. The editor does not mark them then.
  const unmarked = $derived(tooManySpecialChars(text));

  onMount(() => {
    let gone = false;
    let made: Editor | undefined;
    import("./editor").then(
      ({ createEditor }) => {
        if (gone || !host) return;
        made = createEditor(host, { text, wrap, lineNumbers });
        editor = made;
      },
      () => {
        if (!gone) failed = true;
      },
    );

    return () => {
      gone = true;
      editor = undefined;
      made?.destroy();
    };
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    view.setText(text);
    view.setWrap(wrap);
    view.setLineNumbers(lineNumbers);
  });

  // The language loads on its own, so a slow or failed language never holds back the text.
  $effect(() => {
    const view = editor;
    const id = language;
    if (!view) return undefined;
    let stale = false;
    colorsFailed = false;
    (id ? loadLanguage(id) : Promise.resolve(undefined)).then(
      (ext) => {
        if (!stale) view.setLanguage(ext);
      },
      () => {
        if (stale) return;
        view.setLanguage(undefined);
        colorsFailed = id !== undefined && (LANGUAGES as readonly string[]).includes(id);
      },
    );

    return () => {
      stale = true;
    };
  });
</script>

<!-- The note takes 1.75rem, so the box under it is that much lower: the page keeps no scroll bar of its own. -->
<div
  class="contents"
  style:--code-note={(failed || colorsFailed ? 1 : 0) + (unmarked ? 1 : 0) > 0
    ? `${((failed || colorsFailed ? 1 : 0) + (unmarked ? 1 : 0)) * 1.75}rem`
    : null}
>
  {#if failed || colorsFailed}
    <p data-code-note class="mb-2 text-sm text-muted-foreground">Colors could not load. Showing plain text.</p>
  {/if}
  {#if unmarked}
    <p data-code-note data-special-note class="mb-2 text-sm text-muted-foreground">{SPECIAL_CHARS_NOTE}</p>
  {/if}
  {#if failed}
    <pre
      class="h-[calc(var(--pane-max,100dvh)-var(--code-note,0rem))] overflow-auto overscroll-contain rounded-lg border bg-card p-3 font-mono text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
  {:else}
    <div bind:this={host} class="code-view min-w-0 max-w-full rounded-lg border bg-card"></div>
  {/if}
</div>
