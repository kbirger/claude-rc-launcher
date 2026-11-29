<script lang="ts">
  import Desktop from "@tabler/icons-svelte/icons/device-desktop";
  import GitBranch from "@tabler/icons-svelte/icons/git-branch";
  import Play from "@tabler/icons-svelte/icons/player-play";
  import Stop from "@tabler/icons-svelte/icons/player-stop";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import type { GlobalSession } from "./api";
  import {
    backgroundOffer,
    sessionBranch,
    sessionDetail,
    sessionState,
    sessionsHref,
    sessionTitle,
    stopOffer,
    worktreeName,
  } from "./format";

  // One row of the session list: the name, the state, the node and the instance, and the details.
  // `where` shows the node and the instance. The list of one instance turns it off: its heading already says it.
  // A writer sees the play and stop buttons. `busy` disables them while a call of this row runs. The list owns the calls.
  let {
    session,
    now,
    where = true,
    canWrite = false,
    busy = false,
    onstart,
    onstop,
  }: {
    session: GlobalSession;
    now: number;
    where?: boolean;
    canWrite?: boolean;
    busy?: boolean;
    onstart?: (session: GlobalSession) => void;
    onstop?: (session: GlobalSession) => void;
  } = $props();
  const wt = $derived(worktreeName(session.root));
  const branch = $derived(sessionBranch(session));
  const play = $derived(canWrite ? backgroundOffer(session) : undefined);
  const stop = $derived(canWrite ? stopOffer(session) : undefined);
  const stopLabel = $derived(
    stop === "server" ? "Stop this session. It starts again when someone opens it." : "Stop this session",
  );
  const PLAY = "Start in background with Remote Control";
</script>

<!-- The row is not one link, because a button inside a link is invalid. The link is the name: its ::after covers the whole card, so a click anywhere opens the session, and the buttons sit above it (z-10). -->
<Card.Root size="sm" class="relative min-h-11 min-w-0 gap-1 *:px-4">
  {@const title = sessionTitle(session)}
  {@const st = sessionState(session)}
  <Card.Header class="grid-cols-[minmax(0,1fr)] gap-1 has-data-[slot=card-action]:grid-cols-[minmax(0,1fr)_auto]">
    <!-- The name has the first line and is cut with an ellipsis when it is too long (the full name is the tooltip). At the end of the line: the status dot (green when live, gray when offline; it pulses while busy). A Remote Control session shows a desktop icon with the dot on its corner. -->
    <div class="flex items-start justify-between gap-2">
      <span
        data-session-title
        class="min-w-0 flex-1 truncate {title ? 'font-semibold' : 'font-normal text-muted-foreground'}"
        {title}
      >
        <a
          href={sessionsHref({ host: session.host.id, instance: session.instance.id, session: session.id })}
          class="no-underline outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
        >
          {title ?? "Untitled session"}
        </a>
      </span>
      <span class="flex h-6 flex-none items-center gap-2">
        {#if st.remoteControl}
          <!-- The icon has the text color. The status dot sits on its lower right corner. It is positioned, so it paints above the link's ::after: pointer-events-none lets a tap on it reach the link. -->
          <span
            class="pointer-events-none relative inline-flex"
            title={`Remote Control. ${st.title}`}
            role="img"
            aria-label={`Remote Control. ${st.title}`}
          >
            <Desktop size={20} aria-hidden="true" />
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
      </span>
    </div>
    {#if where}<div class="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-session-where>
        {session.host.name} · {session.instance.name}
      </div>{/if}
    {#if play || stop}
      <Card.Action class="relative z-10 flex gap-1">
        {#if play}
          <Button
            variant="outline"
            size="icon"
            class="disabled:pointer-events-auto"
            disabled={busy}
            onclick={() => onstart?.(session)}
            aria-label={PLAY}
            title={PLAY}
          >
            <Play aria-hidden="true" />
          </Button>
        {/if}
        {#if stop}
          <Button
            variant="outline"
            size="icon"
            class="disabled:pointer-events-auto"
            disabled={busy}
            onclick={() => onstop?.(session)}
            aria-label={stopLabel}
            title={stopLabel}
          >
            <Stop aria-hidden="true" />
          </Button>
        {/if}
      </Card.Action>
    {/if}
  </Card.Header>
  <Card.Content>
    <div class="flex flex-wrap gap-x-2 text-muted-foreground">
      {#each sessionDetail(session, now) as part, i (i)}
        <span class={i === 0 ? "font-mono" : "min-w-0 [overflow-wrap:anywhere]"}>{part}</span>
      {/each}
      {#if branch}<span data-session-branch class="inline-flex min-w-0 items-center gap-1">
          <GitBranch size={14} class="flex-none" aria-hidden="true" /><span class="min-w-0 [overflow-wrap:anywhere]">
            {branch}
          </span>
        </span>{/if}
      {#if wt}<span class="min-w-0 [overflow-wrap:anywhere]">work tree: {wt}</span>{/if}
    </div>
  </Card.Content>
</Card.Root>
