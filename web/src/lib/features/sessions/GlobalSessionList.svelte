<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import CardGrid from "#lib/components/CardGrid.svelte";
  import { onMount } from "svelte";
  import ConfirmDialog, { type Ask } from "../../shared/ui/ConfirmDialog.svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Search from "@tabler/icons-svelte/icons/search";
  import { Input } from "#lib/components/ui/input/index.js";
  import { connectSessions } from "../../realtime/sessions";
  import { NodeFilter, inFilter, type HostInfo } from "../hosts";
  import { instancesQuery } from "../instances/queries";
  import { actionError, restartAsk } from "./actions";
  import { backgroundOffer, globalMatches, hostNotice, sessionTitle } from "./format";
  import { startBackground, stopSession, type GlobalSession } from "./api";
  import { allSessionsQuery } from "./queries";
  import SessionCard from "./SessionCard.svelte";
  import { sessionKey, sortSessions } from "./sessionorder";
  import { isFilterShortcut } from "../../shell/keys";

  // `pane` is the mode of a narrow list beside an open session: the bar sticks at the top of the pane. `selected` is the `sessionKey` of the open session.
  // The sessions of all nodes. `nodes` is the node selection (empty: all). `host` and `instance` narrow the list to one instance (from the address):
  // the heading then names the instance and its node, and the node filter is gone, because the choice is made.
  let {
    hosts,
    nodes,
    host,
    instance,
    now,
    canWrite = false,
    pane = false,
    selected = "",
    ontoggle,
    onclear,
  }: {
    hosts: HostInfo[];
    nodes: string[];
    host: string;
    instance: string;
    now: number;
    canWrite?: boolean;
    pane?: boolean;
    selected?: string;
    ontoggle: (id: string) => void;
    onclear: () => void;
  } = $props();

  // useQueryClient reads the Svelte context, so it runs at setup. The page holds the sessions stream while it is open.
  const client = useQueryClient();
  onMount(() => connectSessions(client));

  let filter = $state("");
  let filterInput = $state<HTMLInputElement | null>(null);
  // The / key puts the cursor in the filter. The listener lives as long as this list does.
  function onkeydown(event: KeyboardEvent) {
    if (!filterInput || !isFilterShortcut(event, document)) return;
    event.preventDefault();
    filterInput.focus();
  }
  // The instance filter needs both: an address with only an instance gives no filter.
  const filtered = $derived(!!host && !!instance);

  // One source for both: the hub list of all nodes, which the sessions stream keeps fresh. One instance keeps the rows of that host and instance.
  const allSessions = createQuery(allSessionsQuery);

  // The names for the heading come from the host list and the instance list of that node.
  const names = createQuery(() => ({ ...instancesQuery(host), refetchInterval: false as const, enabled: filtered }));
  const instanceName = $derived(names.data?.find((entry) => entry.id === instance)?.name ?? instance.slice(0, 8));
  const nodeName = $derived(hosts.find((entry) => entry.id === host)?.name ?? host);

  const scoped = $derived<GlobalSession[]>(
    (allSessions.data?.sessions ?? []).filter((entry) =>
      filtered ? entry.host.id === host && entry.instance.id === instance : inFilter(nodes, entry.host.id),
    ),
  );
  // The play and stop buttons of the rows. A row's button is disabled while its own call runs. A success shows no text: the sessions stream updates the row. A failure shows an alert above the list. The alert starts with the name of the session (its short id when it has no name).
  let ask = $state<Ask | null>(null);
  let running = $state<string[]>([]);
  let failures = $state<Array<{ key: string; text: string }>>([]);
  async function run(entry: GlobalSession, kind: "start" | "stop", call: () => Promise<unknown>) {
    const key = sessionKey(entry);
    running = [...running, key];
    failures = failures.filter((item) => item.key !== key);

    try {
      await call();
    } catch (error) {
      failures = [
        ...failures,
        { key, text: `${sessionTitle(entry) ?? entry.id.slice(0, 8)}: ${actionError(error, kind)}` },
      ];
    } finally {
      running = running.filter((item) => item !== key);
    }
  }
  const runBackground = (entry: GlobalSession, restart: boolean) =>
    run(entry, "start", () => startBackground(entry.host.id, entry.instance.id, entry.id, restart));
  function startClick(entry: GlobalSession) {
    if (backgroundOffer(entry) === "start") return void runBackground(entry, false);
    ask = {
      ...restartAsk(entry.live?.status === "busy"),
      destructive: true,
      run: () => void runBackground(entry, true),
    };
  }
  const stopClick = (entry: GlobalSession) =>
    void run(entry, "stop", () => stopSession(entry.host.id, entry.instance.id, entry.id));

  const shown = $derived(sortSessions(scoped.filter((entry) => globalMatches(entry, filter))));
  // A node that did not answer is named, so that a missing node is not mistaken for "no sessions". One instance names its own node only.
  const notices = $derived(
    (allSessions.data?.hosts ?? [])
      .filter((entry) => entry.status !== "ok" && (filtered ? entry.id === host : inFilter(nodes, entry.id)))
      .map((entry) => ({ id: entry.id, text: hostNotice(entry) })),
  );
</script>

<svelte:window {onkeydown} />

<h2 class="font-heading mb-3 text-lg font-bold [overflow-wrap:anywhere]">
  {filtered ? `Sessions: ${instanceName} on ${nodeName}` : "Sessions"}
</h2>
{#if allSessions.isPending}
  <p class="text-muted-foreground">Loading sessions...</p>
  <!-- A failed refresh keeps the rows that are there: the error shows only when there is no list. -->
{:else if allSessions.error && !allSessions.data}
  <Alert.Root variant="destructive"><Alert.Description>{allSessions.error.message}</Alert.Description></Alert.Root>
{:else}
  <!-- The node chips and the filter are a bar of their own, with a line between it and the list. It sticks under the header (--header-h) so it stays in view while the list scrolls. Up to 480px wide the header is hidden (--header-h is 0), so it sticks to the top there. -->
  <div
    class={"sticky z-30 mb-3 grid gap-2 border-b bg-background pt-3 pb-3 " +
      (pane ? "top-0" : "top-[max(env(safe-area-inset-top),var(--header-h))] -mx-4 px-4")}
  >
    <!-- The node filter is one button, so it takes the same room for any number of nodes. It shares the row with the text filter. -->
    <div class="flex gap-2">
      {#if hosts.length > 1 && !filtered}<div class="min-w-0 max-w-[50%] shrink-0">
          <NodeFilter {hosts} selected={nodes} {ontoggle} {onclear} />
        </div>{/if}
      <div class="relative min-w-0 flex-1">
        <Search
          size={18}
          class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          type="search"
          bind:ref={filterInput}
          bind:value={filter}
          placeholder="Filter sessions"
          aria-label="Filter sessions"
          aria-keyshortcuts="/"
          class="h-11 pl-10 lg:pr-9"
        />
        {#if !filter}
          <kbd
            aria-hidden="true"
            class="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 rounded border px-1.5 text-xs text-muted-foreground lg:block"
          >
            /
          </kbd>
        {/if}
      </div>
    </div>
    <p class="text-xs text-muted-foreground" aria-live="polite">
      {filter
        ? `${shown.length} of ${scoped.length} sessions`
        : `${scoped.length} ${scoped.length === 1 ? "session" : "sessions"}`}
    </p>
  </div>
  {#each notices as n (n.id)}
    <Alert.Root class="mb-3"><Alert.Description>{n.text}</Alert.Description></Alert.Root>
  {/each}
  {#each failures as failure (failure.key)}
    <Alert.Root variant="destructive" role="alert" class="mb-3">
      <Alert.Description>{failure.text}</Alert.Description>
    </Alert.Root>
  {/each}
  {#if !scoped.length}
    {#if !notices.length}<p class="text-muted-foreground">No sessions yet.</p>{/if}
  {:else if !shown.length}
    <p class="text-muted-foreground">No session matches "{filter}".</p>
  {:else}
    <CardGrid>
      {#each shown as s (sessionKey(s))}
        <li class="min-w-0">
          <SessionCard
            session={s}
            {now}
            where={!filtered}
            {canWrite}
            selected={sessionKey(s) === selected}
            busy={running.includes(sessionKey(s))}
            onstart={startClick}
            onstop={stopClick}
          />
        </li>
      {/each}
    </CardGrid>
  {/if}
{/if}

<ConfirmDialog bind:ask />
