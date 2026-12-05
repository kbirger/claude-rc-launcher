<script lang="ts">
  import LinesSkeleton from "#lib/components/LinesSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { replaceState } from "$app/navigation";
  import { onMount } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ArrowLeft from "~icons/tabler/arrow-left";
  import CloseIcon from "~icons/tabler/x";
  import ExternalLink from "~icons/tabler/external-link";
  import GitBranch from "~icons/tabler/git-branch";
  import WorktreeIcon from "~icons/codicon/worktree-compact";
  import { formatMemory } from "../../shared/memory";
  import { Button, buttonVariants } from "#lib/components/ui/button/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import ConfirmDialog, { type Ask } from "../../shared/ui/ConfirmDialog.svelte";
  import Play from "~icons/tabler/player-play";
  import Restart from "~icons/tabler/rotate-clockwise";
  import Stop from "~icons/tabler/player-stop";
  import FileBrowser from "./FileBrowser.svelte";
  import FilePreview from "./FilePreview.svelte";
  import ProcessTreeDialog from "./ProcessTreeDialog.svelte";
  import OriginIcon from "./OriginIcon.svelte";
  import SessionLine from "./SessionLine.svelte";
  import TouchedList from "./TouchedList.svelte";
  import BlockedMark from "~icons/tabler/alert-triangle-filled";
  import { blockedQuery, SessionPermissions } from "../permissions";
  import { connectSessions } from "../../realtime/sessions";
  import {
    ago,
    backgroundOffer,
    hostNotice,
    noActionReason,
    originLabel,
    safeClaudeUrl,
    sessionsHref,
    sessionTitle,
    stopOffer,
    worktreeName,
  } from "./format";
  import { allSessionsQuery } from "./queries";
  import { startBackground, stopSession } from "./api";
  import { STOP_RED, actionError, restartAsk, stopSuccess } from "./actions";

  // `touched`, `changed` and `folder` are the tabs of the Files section. `permissions` and `blocked` are the tabs of the Permissions section.
  type View = "touched" | "changed" | "folder" | "permissions" | "blocked";
  const VIEWS: readonly string[] = ["touched", "changed", "folder", "permissions", "blocked"];
  // `abs`: a touched file opened by its absolute path (it may be outside the session folder). It wins over `file`.
  type Props = {
    host: string;
    instance: string;
    session: string;
    view: View;
    path: string;
    hidden: boolean;
    file: string;
    abs?: string;
    now: number;
    canWrite?: boolean;
    // `back` shows the way back to the list. `split` puts the file list next to an open file.
    back?: boolean;
    split?: boolean;
  };
  let {
    host,
    instance,
    session,
    view,
    path,
    hidden,
    file,
    abs = "",
    now,
    canWrite = false,
    back = true,
    split = false,
  }: Props = $props();

  // useQueryClient reads the Svelte context, so it runs at setup. The page holds the sessions stream while it is open.
  const client = useQueryClient();
  onMount(() => connectSessions(client));
  // The session comes from the hub list of all nodes, which the sessions stream keeps fresh.
  const allSessions = createQuery(allSessionsQuery);
  // The same query as the Blocked tab. A node without permissions gives an error, and then there is no mark.
  const blocked = createQuery(() => blockedQuery(host, instance, session));
  const summary = $derived(
    allSessions.data?.sessions.find(
      (entry) => entry.host.id === host && entry.instance.id === instance && entry.id === session,
    ),
  );
  // The status of this node's part of the list: when the session is missing, a node that is not ok says why.
  const hostState = $derived(allSessions.data?.hosts.find((entry) => entry.id === host));
  // The name of the instance, for the way back. The instance list is cached by the page before this one.
  const href = (tab: View, extra: { path?: string; file?: string } = {}) =>
    sessionsHref({ host, instance, session, view: tab, ...(tab === "folder" ? { hidden } : {}), ...extra });
  // The tab is state of this page, not a navigation: a click adds no history entry, so Back does not walk through the tabs.
  // The address follows the tab (replaced, not added), so a reload or a Back from a file lands on the same tab.
  // A real navigation (a link, Back) changes `view`, and the tab follows it.
  let current = $derived(view);
  // What each tab shows, in words. It sits under the tabs and follows the selected one.
  const help = {
    touched: "Files that Claude wrote or edited in this session.",
    changed:
      "Files that git shows as changed in the folder since the session started. This includes files that commands made.",
    folder: "Every file in the folder of this session, also files that Claude did not touch.",
  };
  const pick = (value: string) => {
    if (!VIEWS.includes(value)) return;
    const next = value as View;
    current = next;
    replaceState(href(next, next === "folder" ? { path } : {}), {});
  };
  // The background action: a live session needs a confirmation first, because the launcher stops its process.
  const offer = $derived(summary && canWrite ? backgroundOffer(summary) : undefined);
  const stopping = $derived(summary && canWrite ? stopOffer(summary) : undefined);
  const stopLabel = $derived(
    stopping === "server" ? "Stop this session. It starts again when someone opens it." : "Stop this session",
  );
  // A reason shows only on a node that sends remoteControl: an older node does not, and then the view cannot say why.
  // A new node can leave out the origin of a session it cannot place: that session gets the generic reason.
  const reason = $derived(
    summary && canWrite && !offer && !stopping && summary.remoteControl !== undefined
      ? noActionReason(summary)
      : undefined,
  );
  // Only a checked claude.ai address gets the link: the hub passes the node's value on unchanged.
  const claudeUrl = $derived(safeClaudeUrl(summary?.claudeUrl));
  let ask = $state<Ask | null>(null);
  // The process tree dialog. It stays open when the session ends, and then says so.
  let memoryOpen = $state(false);
  // One call runs at a time: both buttons are disabled meanwhile.
  let busy = $state(false);
  let outcome = $state<{ ok: boolean; text: string } | null>(null);
  async function run(kind: "start" | "stop", call: () => Promise<unknown>, success: string) {
    busy = true;
    outcome = null;

    try {
      await call();
      outcome = { ok: true, text: success };
    } catch (error) {
      outcome = { ok: false, text: actionError(error, kind) };
    } finally {
      busy = false;
    }
  }
  const runBackground = (restart: boolean) =>
    run(
      "start",
      () => startBackground(host, instance, session, restart),
      "The session runs in the background with Remote Control. Open it on claude.ai or in the Claude app.",
    );
  function startClick() {
    if (offer === "start") {
      void runBackground(false);
      return;
    }

    ask = {
      ...restartAsk(summary?.live?.status === "busy"),
      destructive: true,
      run: () => void runBackground(true),
    };
  }
  function stopClick() {
    if (stopping) void run("stop", () => stopSession(host, instance, session), stopSuccess(stopping));
  }
  const inPermissions = $derived(current === "permissions" || current === "blocked");
  // The file tabs only render in the Files section, where `current` is one of the three file views.
  const fileView = $derived(current === "changed" || current === "folder" ? current : "touched");
</script>

{#snippet preview()}
  {#if abs}
    <FilePreview
      {host}
      {instance}
      {session}
      file={abs}
      abs
      root={summary?.root}
      back={href("touched")}
      backLabel="Back to touched files"
    />
  {:else}
    <FilePreview
      {host}
      {instance}
      {session}
      {file}
      back={current === "folder" ? href("folder", { path }) : href(current)}
      backLabel={current === "folder"
        ? "Back to folder"
        : current === "changed"
          ? "Back to changed files"
          : "Back to touched files"}
    />
  {/if}
{/snippet}

{#snippet filesSection()}
  <h3 class="font-heading text-sm font-semibold">Files</h3>
  <Tabs.Root value={current} onValueChange={pick}>
    <Tabs.List aria-label="Session files" class="group-data-horizontal/tabs:h-auto w-full">
      <Tabs.Trigger value="touched" class="h-11 text-sm">Touched</Tabs.Trigger>
      <Tabs.Trigger value="changed" class="h-11 text-sm">Changed</Tabs.Trigger>
      <Tabs.Trigger value="folder" class="h-11 text-sm">Folder</Tabs.Trigger>
    </Tabs.List>
    <p class="mt-2 mb-3 text-xs text-muted-foreground">{help[fileView]}</p>
    <Tabs.Content value={current} class="min-w-0">
      {#if allSessions.isPending}
        <LinesSkeleton label="Loading session..." />
      {:else if allSessions.error && !allSessions.data}
        <Alert.Root variant="destructive">
          <Alert.Description>Could not load the session: {allSessions.error.message}</Alert.Description>
        </Alert.Root>
      {:else if !summary && hostState && hostState.status !== "ok"}
        <Alert.Root><Alert.Description>{hostNotice(hostState)}</Alert.Description></Alert.Root>
      {:else if !summary}
        <Alert.Root variant="destructive"><Alert.Description>Session not found.</Alert.Description></Alert.Root>
      {:else if current === "folder"}
        <FileBrowser {host} {instance} {session} {path} {hidden} {now} />
      {:else}
        <TouchedList
          {host}
          {instance}
          {session}
          root={summary.root}
          {now}
          kind={current === "changed" ? "changed" : "touched"}
        />
      {/if}
    </Tabs.Content>
  </Tabs.Root>
{/snippet}

<div class="relative grid grid-cols-[minmax(0,1fr)] gap-3">
  <!-- A file preview needs the room: it has its own Back button, so the session header is left out while a file is open. -->
  {#if !abs && !file}
    {#if back}
      <Button variant="ghost" size="sm" class="-ml-2 h-8 w-fit px-2 text-muted-foreground" href="/sessions">
        <ArrowLeft aria-hidden="true" />Back to sessions
      </Button>
    {:else}
      <!-- On a wide screen the list stays on the left, so the session closes instead of going back. -->
      <Button
        variant="ghost"
        size="icon-touch"
        class="absolute -top-2 right-0"
        href="/sessions"
        aria-label="Close session"
        title="Close session"
      >
        <CloseIcon aria-hidden="true" />
      </Button>
    {/if}
    {#if summary}
      {@const wt = worktreeName(summary.root)}
      <header class="grid gap-1 {back ? '' : 'pr-12'}">
        <h2 class="font-heading text-xl leading-tight font-semibold [overflow-wrap:anywhere]">
          {sessionTitle(summary) ?? "Untitled session"}
        </h2>
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          {#if originLabel(summary.origin)}<span class="inline-flex items-center">
              <OriginIcon origin={summary.origin} size={16} decorative />{originLabel(summary.origin)}
            </span><span aria-hidden="true">·</span>{/if}
          <span class="font-mono text-xs">{summary.id.slice(0, 8)}</span>
          <span aria-hidden="true">·</span>
          <span>{ago(summary.lastActiveAt, now)}</span>
          {#if summary.memory !== undefined}
            <span aria-hidden="true">·</span>
            <span data-session-memory>{formatMemory(summary.memory)}</span>
          {/if}
        </div>
        {#if summary.branch || wt}
          <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            {#if summary.branch}<SessionLine mark="branch" icon={GitBranch} label="Branch" text={summary.branch} />{/if}
            {#if wt}<SessionLine mark="worktree" icon={WorktreeIcon} label="Work tree" text={wt} />{/if}
          </div>
        {/if}
      </header>
      {#if offer || stopping || claudeUrl || reason || summary.live}
        <div class="flex flex-wrap items-center gap-2">
          {#if reason}<p data-session-reason class="text-sm text-muted-foreground">{reason}</p>{/if}
          {#if offer}
            <Button variant="outline" class="w-fit" disabled={busy} onclick={startClick}>
              {#if offer === "restart"}
                <Restart aria-hidden="true" />Restart with Remote Control
              {:else}
                <Play aria-hidden="true" />Start in background with Remote Control
              {/if}
            </Button>
          {/if}
          {#if claudeUrl}
            <!-- eslint-disable svelte/no-navigation-without-resolve -- an external address, not a route of this app -->
            <a
              class={buttonVariants({ variant: "outline" }) + " w-fit"}
              href={claudeUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open in Claude (opens in a new tab)"
            >
              <ExternalLink aria-hidden="true" />Open in Claude
            </a>
            <!-- eslint-enable svelte/no-navigation-without-resolve -->
          {/if}
          {#if summary.live}
            <Button variant="outline" class="w-fit" onclick={() => (memoryOpen = true)}>Memory</Button>
          {/if}
          {#if stopping}
            <Button
              variant="outline"
              size="icon"
              disabled={busy}
              onclick={stopClick}
              class={STOP_RED}
              aria-label={stopLabel}
              title={stopLabel}
            >
              <Stop aria-hidden="true" />
            </Button>
          {/if}
        </div>
      {/if}
      {#if outcome}
        {#if outcome.ok}
          <Alert.Root role="status"><Alert.Description>{outcome.text}</Alert.Description></Alert.Root>
        {:else}
          <Alert.Root variant="destructive" role="alert">
            <Alert.Description>{outcome.text}</Alert.Description>
          </Alert.Root>
        {/if}
      {/if}
    {/if}
    <!-- The tabs are page state, and a pick replaces the address. -->
    <Tabs.Root
      value={inPermissions ? "permissions" : "files"}
      onValueChange={(value) => pick(value === "permissions" ? "permissions" : "touched")}
    >
      <Tabs.List aria-label="Session sections" class="group-data-horizontal/tabs:h-auto w-full">
        <Tabs.Trigger value="files" class="h-11 text-sm">Files</Tabs.Trigger>
        <Tabs.Trigger value="permissions" class="h-11 text-sm">
          <!-- The mark is absolute, so it does not move the word or change the size of the tab. -->
          <span class="relative">
            Permissions{#if blocked.data?.length}<BlockedMark
                role="img"
                aria-label="has blocked requests"
                data-blocked-mark
                class="absolute top-1/2 left-full ml-1 -translate-y-1/2 text-warning"
              />{/if}
          </span>
        </Tabs.Trigger>
      </Tabs.List>
    </Tabs.Root>
  {/if}

  {#if abs || file}
    {#if split}
      <!-- The file list stays on the left and scrolls on its own. The preview takes the rest. -->
      <div class="grid grid-cols-[24rem_minmax(0,1fr)] gap-6">
        <div
          class="sticky top-[max(env(safe-area-inset-top),var(--header-h))] max-h-[calc(100dvh-var(--header-h)-2rem)] min-w-0 self-start overflow-y-auto"
        >
          {@render filesSection()}
        </div>
        <div class="min-w-0">{@render preview()}</div>
      </div>
    {:else}
      {@render preview()}
    {/if}
  {:else if inPermissions}
    <SessionPermissions
      {host}
      {instance}
      {session}
      view={current === "blocked" ? "blocked" : "permissions"}
      {now}
      live={summary?.live !== undefined}
      onpick={pick}
    />
  {:else}
    {@render filesSection()}
  {/if}
</div>

<ConfirmDialog bind:ask />
<ProcessTreeDialog {host} {instance} {session} bind:open={memoryOpen} />
