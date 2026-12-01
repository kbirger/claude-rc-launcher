<script lang="ts">
  import LinesSkeleton from "#lib/components/LinesSkeleton.svelte";
  import type { ResolvedPathname } from "$app/types";
  import type { Attachment } from "svelte/attachments";
  import * as Accordion from "#lib/components/ui/accordion/index.js";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { createQuery } from "@tanstack/svelte-query";
  import Code from "@tabler/icons-svelte/icons/code";
  import Download from "@tabler/icons-svelte/icons/download";
  import Eye from "@tabler/icons-svelte/icons/eye";
  import TextWrap from "@tabler/icons-svelte/icons/text-wrap";
  import ArrowLeft from "@tabler/icons-svelte/icons/arrow-left";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Toggle } from "#lib/components/ui/toggle/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import { downloadUrl } from "./api";
  import CodeView from "./CodeView.svelte";
  import { baseName, humanSize, relativeTo } from "./format";
  import Marquee from "./Marquee.svelte";
  import { formatText } from "./formatted";
  import FormattedText from "./FormattedText.svelte";
  import { previewQuery } from "./queries";
  import { showsInPre, viewKind } from "./viewkind";

  // `abs`: `file` is the absolute path of a touched file outside the session folder.
  type Props = {
    host: string;
    instance: string;
    session: string;
    file: string;
    abs?: boolean;
    /** The root folder of the session. An absolute path below it shows relative to it. */
    root?: string;
    back: ResolvedPathname;
    backLabel?: string;
  };
  let { host, instance, session, file, abs = false, root, back, backLabel = "Back" }: Props = $props();

  const query = createQuery(() => previewQuery(host, instance, session, file, abs));
  const name = $derived(baseName(file));
  // A file inside the session folder already has a relative path. An absolute path shows relative to the session root when it is below it.
  const shownPath = $derived((abs && root ? relativeTo(root, file) : undefined) ?? file);
  // Markdown opens rendered. Code and large plain text open wrapped, as the plain view always did.
  let rendered = $state(true);
  let wrap = $state(true);

  // The preview pane fills the screen below the controls and scrolls inside itself, so the page never gets a scroll bar of
  // its own. --pane-top is the distance from the top of the page to the pane. --pane-max is what is left of the screen
  // under it: the pane reaches the bottom of the screen and the fixed bottom navigation floats over it, as on the other
  // screens. --pane-end is the room of the navigation (--nav-room, the same room that the page column keeps free). It is padding at the
  // end of the pane, so the last line can scroll clear of the navigation. The wrapper takes back the bottom padding of the
  // page column, so the page does not scroll. In a very low window (a phone on its side) the pane keeps 150 px and the page
  // scrolls instead.
  let paneTop = $state(0);
  // Measures the top of the pane now, and again when the window or the rows above it change size. Only one pane shows
  // at a time, so the pane that mounts takes over the measuring.
  const measurePane: Attachment<HTMLElement> = (node) => {
    let frame = 0;

    const measure = () => {
      frame = 0;
      // Only a write: a read of paneTop here would make the attachment run again for each new value.
      paneTop = Math.round(node.getBoundingClientRect().top + window.scrollY);
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };

    measure();
    // The rows above the pane change height when a banner shows or the window turns. Measuring after the frame avoids a resize loop.
    const watcher = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    watcher?.observe(document.body);
    window.addEventListener("resize", schedule);

    return () => {
      watcher?.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  };
  const PANE = "min-w-0 h-[var(--pane-max)] overflow-auto overscroll-contain pb-[calc(var(--pane-end)+0.75rem)]";
</script>

<!-- One small row of controls above the pane, all as tall as each other: Rendered or Source (markdown) with the Wrap switch next to it, and Download on the right. -->
{#snippet controls(markdown: boolean, showWrap: boolean)}
  <div class="flex flex-wrap items-center gap-2">
    {#if markdown}
      <ToggleGroup.Root
        type="single"
        variant="outline"
        size="default"
        aria-label="Markdown view"
        value={rendered ? "rendered" : "source"}
        onValueChange={(value) => {
          if (value) rendered = value === "rendered";
        }}
      >
        <ToggleGroup.Item value="rendered" class="h-8 px-2.5"><Eye aria-hidden="true" />Rendered</ToggleGroup.Item>
        <ToggleGroup.Item value="source" class="h-8 px-2.5"><Code aria-hidden="true" />Source</ToggleGroup.Item>
      </ToggleGroup.Root>
    {/if}
    {#if showWrap}
      <Toggle
        variant="outline"
        class="h-8 px-2.5"
        bind:pressed={wrap}
        aria-label="Wrap long lines"
        title="Wrap long lines"
      >
        <TextWrap aria-hidden="true" />Wrap
      </Toggle>
    {/if}
    <div class="ml-auto">{@render download()}</div>
  </div>
{/snippet}

{#snippet download()}
  {#if query.data}
    <Button
      variant="outline"
      class="h-8 border-primary/40 text-primary hover:bg-primary/10 hover:text-primary"
      externalHref={downloadUrl(host, instance, session, file, { abs })}
      download={name}
    >
      <Download aria-hidden="true" />Download
    </Button>
  {/if}
{/snippet}

<!-- Plain text. A short text with no long line is a pre box. Any other text is a CodeView with no language, so a 512 KB file does not make a giant page and a long line does not make a slow layout. A markdown file that could not be formatted always uses CodeView: a pre box lays out a long unbroken line slowly. -->
{#snippet plain(text: string, code: boolean = false)}
  {#if !code && showsInPre(text)}
    {@render controls(false, false)}
    <pre
      {@attach measurePane}
      data-preview="plain"
      class="{PANE} rounded-lg border bg-card p-3 font-mono text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
  {:else}
    {@render controls(false, true)}
    <div {@attach measurePane} data-preview="plain" class="min-w-0"><CodeView {text} {wrap} /></div>
  {/if}
{/snippet}

<div
  class="-mb-(--nav-room) grid gap-3"
  style="--pane-end: var(--nav-room); --pane-max: max(150px, calc(100dvh - {paneTop}px - 1px))"
>
  <!-- Back on a row of its own, then the name. Open the name for the path and the size. -->
  <Button class="-ml-2 h-8 w-fit px-2 text-muted-foreground" variant="ghost" size="sm" href={back}>
    <ArrowLeft aria-hidden="true" />{backLabel}
  </Button>
  {#if query.data}
    {@const preview = query.data}
    <!-- The name is the header. Open it for the path and the size. -->
    <Accordion.Root type="single" class="min-w-0">
      <Accordion.Item value="details" class="border-b-0">
        <Accordion.Trigger class="min-h-9 py-1 font-semibold [overflow-wrap:anywhere]">
          {preview.name}
        </Accordion.Trigger>
        <Accordion.Content class="grid min-w-0 gap-0.5 pb-1 text-muted-foreground">
          <Marquee text={shownPath} />
          <div>{humanSize(preview.size)}</div>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>
  {/if}
  {#if query.isPending}
    <LinesSkeleton label="Loading file..." />
  {:else if query.error}
    <Alert.Root variant="destructive"><Alert.Description>{query.error.message}</Alert.Description></Alert.Root>
  {:else if query.data}
    {@const preview = query.data}
    {#if preview.kind === "text"}
      {#if preview.truncated}
        <p class="text-sm text-warning">
          Showing only the start of {humanSize(preview.size)}. Download the file for the rest.
        </p>
      {/if}
      {@const text = preview.text ?? ""}
      {@const plan = viewKind(preview.name, text.length)}
      {#if plan.kind === "markdown"}
        {#await formatText(preview.name, text)}
          <p class="text-muted-foreground">Rendering...</p>
        {:then result}
          {#if result.kind === "markdown"}
            {@render controls(true, !rendered)}
            {#if rendered}
              <div {@attach measurePane} data-preview="rendered" class="{PANE} rounded-lg border bg-card p-3">
                <FormattedText html={result.html} />
              </div>
            {:else}
              <div {@attach measurePane} data-preview="source" class="min-w-0">
                <CodeView {text} language="markdown" {wrap} />
              </div>
            {/if}
          {:else}
            {#if result.note}<p class="text-sm text-muted-foreground">{result.note}</p>{/if}
            {@render plain(text, true)}
          {/if}
        {/await}
      {:else if plan.kind === "code"}
        {@render controls(false, true)}
        <div {@attach measurePane} data-preview="code" class="min-w-0">
          <CodeView {text} language={plan.language} {wrap} />
        </div>
      {:else}
        {#if plan.note}<p class="text-sm text-muted-foreground">{plan.note}</p>{/if}
        {@render plain(text)}
      {/if}
    {:else}
      <p class="text-muted-foreground" data-preview="binary">This file is not text, so it has no preview.</p>
      {@render controls(false, false)}
    {/if}
  {/if}
</div>
