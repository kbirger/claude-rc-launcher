<script lang="ts">
  import Desktop from "~icons/tabler/device-desktop";
  import ExternalLink from "~icons/tabler/external-link";
  import GitBranch from "~icons/tabler/git-branch";
  import WorktreeIcon from "~icons/codicon/worktree-compact";
  import InfoCircle from "~icons/tabler/info-circle";
  import Play from "~icons/tabler/player-play";
  import Restart from "~icons/tabler/rotate-clockwise";
  import Stop from "~icons/tabler/player-stop";
  import MemoryIcon from "~icons/lucide/memory-stick";
  import { formatMemory } from "../../shared/memory";
  import { ago } from "../../shared/time";
  import { Button } from "#lib/components/ui/button/index.js";
  import EntityCard, { stripLabel } from "#lib/components/EntityCard.svelte";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import OriginIcon from "./OriginIcon.svelte";
  import SessionLine from "./SessionLine.svelte";
  import type { GlobalSession } from "./api";
  import {
    backgroundOffer,
    noActionReason,
    safeClaudeUrl,
    sessionBranch,
    sessionState,
    sessionsHref,
    sessionTitle,
    shortDate,
    stopOffer,
    worktreeName,
  } from "./format";
  import { STOP_RED } from "./actions";

  // One row of the session list: the name, the state, the node and the instance, and the details.
  // `where` shows the node and the instance. The list of one instance turns it off: its heading already says it.
  // A writer sees the play and stop buttons. `busy` disables them while a call of this row runs. The list owns the calls.
  let {
    session,
    now,
    where = true,
    canWrite = false,
    busy = false,
    selected = false,
    onstart,
    onstop,
    onmemory,
  }: {
    session: GlobalSession;
    now: number;
    where?: boolean;
    canWrite?: boolean;
    busy?: boolean;
    selected?: boolean;
    onstart?: (session: GlobalSession) => void;
    onstop?: (session: GlobalSession) => void;
    onmemory?: (session: GlobalSession) => void;
  } = $props();
  const wt = $derived(worktreeName(session.root));
  const branch = $derived(sessionBranch(session));
  const play = $derived(canWrite ? backgroundOffer(session) : undefined);
  const stop = $derived(canWrite ? stopOffer(session) : undefined);
  const stopLabel = $derived(
    stop === "server" ? "Stop this session. It starts again when someone opens it." : "Stop this session",
  );
  // A reason shows only on a node that sends remoteControl: an older node does not, and then the card cannot say why.
  // A new node can leave out the origin of a session it cannot place: that row gets the generic reason.
  const reason = $derived(
    canWrite && !play && !stop && session.remoteControl !== undefined ? noActionReason(session) : undefined,
  );
  // Only a checked claude.ai address gets the button: the hub passes the node's value on unchanged.
  const claudeUrl = $derived(safeClaudeUrl(session.claudeUrl));
  // Memory is for every role. A stopped session has no processes.
  const showMemory = $derived(!!session.live && !!onmemory);
  const shortId = $derived(session.id.slice(0, 8));
  const playLabel = $derived(
    play === "restart" ? "Restart with Remote Control" : "Start in background with Remote Control",
  );
  const title = $derived(sessionTitle(session));
  const st = $derived(sessionState(session));
</script>

<!-- The row is not one link, because a button inside a link is invalid. EntityCard makes the name a link whose overlay covers the card, and puts the buttons above it. -->
{#snippet titleSnippet()}
  <OriginIcon origin={session.origin} size={16} />
  <span data-session-title class={title ? "" : "font-normal text-muted-foreground"}>{title ?? "Untitled session"}</span>
{/snippet}
{#snippet statusSnippet()}
  {#if st.remoteControl}
    <!-- The icon has the text color. The status dot sits on its lower right corner. -->
    <span
      class="relative inline-flex"
      title={`Remote Control. ${st.title}`}
      role="img"
      aria-label={`Remote Control. ${st.title}`}
    >
      <Desktop width={20} height={20} aria-hidden="true" />
      <span
        class={"absolute -right-1 -bottom-1 size-2.5 rounded-full ring-2 ring-card " +
          (st.live ? "bg-success" : "bg-muted-foreground/50") +
          (st.busy ? " animate-pulse" : "")}
      ></span>
    </span>
  {:else}
    <span
      class={"size-2.5 rounded-full " +
        (st.live ? "bg-success" : "bg-muted-foreground/50") +
        (st.busy ? " animate-pulse" : "")}
      title={st.title}
      role="img"
      aria-label={st.title}
    ></span>
  {/if}
{/snippet}
{#snippet subtitleSnippet()}
  <span data-session-where>{session.host.name} · {session.instance.name}</span>
{/snippet}
{#snippet detailSnippet()}
  <div class="flex max-w-full min-w-0 flex-wrap gap-x-2 text-muted-foreground">
    <span class="flex w-full min-w-0 items-center gap-2">
      <span class="min-w-0 truncate font-mono" title={shortId} data-session-detail>{shortId}</span>
      <span class="ml-auto flex flex-none items-center gap-3" data-session-end>
        {#if session.memory !== undefined}
          <span class="inline-flex items-center gap-1" data-session-memory>
            <MemoryIcon width={14} height={14} aria-hidden="true" />
            <span class="sr-only">Memory</span>
            {formatMemory(session.memory)}
          </span>
        {/if}
        <SessionLine
          mark="time"
          label="Last active"
          text={ago(session.lastActiveAt, now)}
          full={shortDate(session.lastActiveAt, now)}
        />
      </span>
    </span>
    <!-- A full-width box: the work tree icon and the branch have their own line. The list shows no work tree name. -->
    {#if wt || branch}
      <span class="flex w-full min-w-0 items-center gap-1" data-session-git>
        {#if wt}
          <span class="inline-flex flex-none" data-session-worktree role="img" aria-label="Work tree">
            <WorktreeIcon width={14} height={14} aria-hidden="true" />
          </span>
        {/if}
        {#if branch}<SessionLine mark="branch" icon={GitBranch} label="Branch" text={branch} />{/if}
      </span>
    {/if}
  </div>
{/snippet}
{#snippet links()}
  {#if showMemory}
    <Button variant="ghost" size="sm" aria-label="Memory" title="Memory" onclick={() => onmemory?.(session)}>
      <MemoryIcon aria-hidden="true" /><span class={stripLabel}>Memory</span>
    </Button>
  {/if}
  {#if claudeUrl}
    <Button
      variant="ghost"
      size="sm"
      aria-label="Open in Claude (opens in a new tab)"
      title="Open in Claude"
      onclick={() => window.open(claudeUrl, "_blank", "noopener,noreferrer")}
    >
      <ExternalLink aria-hidden="true" /><span class={stripLabel}>Open in Claude</span>
    </Button>
  {/if}
{/snippet}
{#snippet buttons()}
  {#if reason}
    <Popover.Root>
      <Popover.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="icon" aria-label="Why no action" title="Why no action">
            <InfoCircle aria-hidden="true" />
          </Button>
        {/snippet}
      </Popover.Trigger>
      <Popover.Content align="end" class="w-64">{reason}</Popover.Content>
    </Popover.Root>
  {/if}
  {#if play}
    <Button
      variant="ghost"
      size="icon"
      disabled={busy}
      onclick={() => onstart?.(session)}
      aria-label={playLabel}
      title={playLabel}
    >
      {#if play === "restart"}<Restart aria-hidden="true" />{:else}<Play aria-hidden="true" />{/if}
    </Button>
  {/if}
  {#if stop}
    <Button
      variant="ghost"
      size="icon"
      disabled={busy}
      onclick={() => onstop?.(session)}
      class={STOP_RED}
      aria-label={stopLabel}
      title={stopLabel}
    >
      <Stop aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

<EntityCard
  href={sessionsHref({ host: session.host.id, instance: session.instance.id, session: session.id })}
  title={titleSnippet}
  titleText={title}
  status={statusSnippet}
  subtitle={where ? subtitleSnippet : undefined}
  actions={showMemory || claudeUrl ? links : undefined}
  actionsEnd={play || stop || reason ? buttons : undefined}
  {selected}
  class="min-w-0"
>
  {@render detailSnippet()}
</EntityCard>
