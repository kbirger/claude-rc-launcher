<script lang="ts">
  import { page } from "$app/state";
  import { GlobalSessionList, SessionView, showHidden } from "#lib/features/sessions";
  import { mediaQuery } from "#lib/shared/media.svelte";
  import { getShell } from "#lib/shell/context";

  const shell = getShell();
  const params = $derived(page.url.searchParams);
  // The host and instance come from the address: a session is on one node, whatever the node chips show.
  const host = $derived(params.get("host") ?? "");
  const instance = $derived(params.get("instance") ?? "");
  const session = $derived(params.get("session") ?? "");
  const VIEWS = ["touched", "changed", "folder", "permissions", "blocked"] as const;
  const view = $derived(VIEWS.find((candidate) => candidate === params.get("view")) ?? "touched");
  const path = $derived(params.get("path") ?? "");
  const hidden = $derived(showHidden(params.get("hidden"), path));
  const now = $derived(shell.now.getTime());
  // From 1280px wide the list stays on the left of the open session. Where `matchMedia` is missing (the tests), this is false.
  const wide = mediaQuery("min-width: 1280px");
  const file = $derived(params.get("file") ?? "");
  const abs = $derived(params.get("abs") ?? "");
  const open = $derived(!!session && !!host && !!instance);
  const key = $derived(`${host}|${instance}|${session}`);
</script>

{#snippet sessionView(back: boolean, split: boolean)}
  <!-- A new session gets a new view, so no state of the last one stays. -->
  {#key key}
    <SessionView
      {host}
      {instance}
      {session}
      {view}
      {path}
      {hidden}
      {file}
      {abs}
      {now}
      {back}
      {split}
      canWrite={shell.can("write")}
    />
  {/key}
{/snippet}

{#if open && wide.current && (file || abs)}
  {@render sessionView(true, true)}
{:else if open && wide.current}
  <!-- The list stays mounted when the open session changes: it is outside the key of the view. -->
  <div class="grid grid-cols-[24rem_minmax(0,1fr)] gap-6">
    <!-- The pane scrolls on its own, which cuts off what draws outside its box: pl-1 and pb-1 leave room for the card
         borders and the selection ring. pr-3 keeps the cards away from a scroll bar that takes room (Windows, Linux),
         and -mr-3 moves the pane into the column gap by the same amount, so the cards keep their width. The scroll bar
         then sits in the gap. A scroll bar that floats (macOS, phones) takes no room. -->
    <div
      class="sticky top-[max(env(safe-area-inset-top),var(--header-h))] -mr-3 max-h-[calc(100dvh-var(--header-h)-2rem)] min-w-0 self-start overflow-y-auto pb-1 pl-1 pr-3 [scrollbar-gutter:stable] [scrollbar-width:thin]"
    >
      <GlobalSessionList
        pane
        selected={key}
        hosts={shell.sessionHosts}
        nodes={shell.nodes.selected}
        host=""
        instance=""
        {now}
        canWrite={shell.can("write")}
        ontoggle={shell.nodes.toggle}
        onclear={shell.nodes.clear}
      />
    </div>
    <div class="min-w-0">{@render sessionView(false, false)}</div>
  </div>
{:else if open}
  <div class="mx-auto w-full max-w-[720px]">{@render sessionView(true, false)}</div>
{:else if session}
  <p class="text-muted-foreground">This address has no node or instance. Open the session from the list.</p>
{:else}
  <GlobalSessionList
    hosts={shell.sessionHosts}
    nodes={shell.nodes.selected}
    {host}
    {instance}
    {now}
    canWrite={shell.can("write")}
    ontoggle={shell.nodes.toggle}
    onclear={shell.nodes.clear}
  />
{/if}
