<script lang="ts">
  import CardSkeleton from "#lib/components/CardSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import CardGrid from "#lib/components/CardGrid.svelte";
  import { onMount } from "svelte";
  import ConfirmDialog, { type Ask } from "../../shared/ui/ConfirmDialog.svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Search from "~icons/tabler/search";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { connectSessions } from "../../realtime/sessions";
  import { NodeFilter, inFilter, type HostInfo } from "../hosts";
  import { instancesQuery } from "../instances/queries";
  import { actionError, restartAsk } from "./actions";
  import { backgroundOffer, globalMatches, hostNotice, sessionTitle } from "./format";
  import { startBackground, stopSession, type GlobalSession } from "./api";
  import { allSessionsQuery } from "./queries";
  import ChevronDown from "~icons/tabler/chevron-down";
  import ChevronRight from "~icons/tabler/chevron-right";
  import Server from "~icons/tabler/server";
  import InstanceFilter from "./InstanceFilter.svelte";
  import {
    GROUPS_KEY,
    INSTANCE_FILTER_KEY,
    inInstances,
    pruneKeys,
    readKeys,
    toggleKey,
    writeKeys,
  } from "./instancefilter";
  import {
    filterCount,
    matchesOptions,
    readOptions,
    sortRows,
    writeOptions,
    type ListOptions,
    type SortKey,
    type StatusKey,
    type TypeKey,
  } from "./listoptions";
  import ProcessTreeDialog from "./ProcessTreeDialog.svelte";
  import SessionCard from "./SessionCard.svelte";
  import SessionFilterMenu from "./SessionFilterMenu.svelte";
  import SessionSortMenu from "./SessionSortMenu.svelte";
  import { groupKey, groupSessions } from "./sessiongroups";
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
    if (backgroundOffer(entry) === "start") {
      void runBackground(entry, false);
      return;
    }

    ask = {
      ...restartAsk(entry.live?.status === "busy"),
      destructive: true,
      run: () => void runBackground(entry, true),
    };
  }
  const stopClick = (entry: GlobalSession) =>
    void run(entry, "stop", () => stopSession(entry.host.id, entry.instance.id, entry.id));

  // The list owns the process tree dialog, so that it stays open when its card moves to another group or filter.
  let memoryOf = $state.raw<{ host: string; instance: string; session: string }>();
  let memoryOpen = $state(false);
  function showMemory(entry: GlobalSession) {
    memoryOf = { host: entry.host.id, instance: entry.instance.id, session: entry.id };
    memoryOpen = true;
  }

  // The groups: by node in the order of the Nodes menu, then by instance name. The Instances menu offers the instances
  // that have sessions within the node filter. A saved choice that is not an option is ignored, so it cannot empty the
  // list. Both choices are saved per tab, like the node filter.
  const uid = $props.id();
  const hostOrder = $derived(hosts.map((entry) => entry.id));
  const sorted = $derived(sortSessions(scoped));
  const options = $derived(filtered ? [] : groupSessions(sorted, hostOrder));
  const instanceCount = $derived(options.reduce((count, node) => count + node.instances.length, 0));
  let instances = $state(readKeys(INSTANCE_FILTER_KEY));
  // With one instance on offer there is no Instances button, so a saved choice must not narrow the list either.
  const active = $derived(instanceCount > 1 ? pruneKeys(instances, options) : []);
  function saveInstances(keys: string[]) {
    instances = keys;
    writeKeys(INSTANCE_FILTER_KEY, keys);
  }
  let closed = $state(readKeys(GROUPS_KEY));
  function toggleGroup(key: string) {
    closed = toggleKey(closed, key);
    writeKeys(GROUPS_KEY, closed);
  }

  // The filter and sort menus. The choices are saved per tab, like the node and instance filters.
  let listOptions = $state(readOptions());
  function setOptions(next: ListOptions) {
    listOptions = next;
    writeOptions(next);
  }
  // The empty state says which filters hide the rows. A saved menu filter must not be blamed on the text.
  const emptyText = $derived(
    filterCount(listOptions) === 0
      ? `No session matches "${filter}".`
      : filter
        ? `No session matches "${filter}" with the filters.`
        : "No session matches the filters.",
  );
  const clearFilters = () => setOptions({ ...listOptions, status: [], type: [] });
  const toggleChoice = (part: "status" | "type", key: StatusKey | TypeKey) =>
    setOptions({ ...listOptions, [part]: toggleKey(listOptions[part], key) });

  const shown = $derived(
    sortRows(
      sorted.filter(
        (entry) =>
          inInstances(active, groupKey(entry.host.id, entry.instance.id)) &&
          globalMatches(entry, filter) &&
          matchesOptions(entry, listOptions),
      ),
      listOptions,
    ),
  );
  const groups = $derived(groupSessions(shown, hostOrder));
  // Without grouping the list is one grid, and the cards name their node and instance. One instance has no grouping.
  const flat = $derived(!listOptions.grouped && !filtered);
  const narrowed = $derived(!!filter || active.length > 0 || filterCount(listOptions) > 0);
  const showNodes = $derived(hosts.length > 1 && !filtered);
  const showInstances = $derived(instanceCount > 1);
  // The Nodes and Instances buttons share the width of their row. From the sm breakpoint, beside the text filter, they
  // take the room of their text. In the narrow pane the row has its own line at any width.
  const cellClass = $derived(
    "min-w-0 flex-1 [&_button]:w-full" + (pane ? "" : " sm:max-w-64 sm:flex-none sm:[&_button]:w-fit"),
  );
  // A node that did not answer is named, so that a missing node is not mistaken for "no sessions". One instance names its own node only.
  const notices = $derived(
    (allSessions.data?.hosts ?? [])
      .filter((entry) => entry.status !== "ok" && (filtered ? entry.id === host : inFilter(nodes, entry.id)))
      .map((entry) => ({ id: entry.id, text: hostNotice(entry) })),
  );
</script>

<svelte:window {onkeydown} />

<!-- The cards do not name the node and the instance: the group headings or the page heading do. -->
{#snippet grid(rows: GlobalSession[], where: boolean)}
  <CardGrid>
    {#each rows as s (sessionKey(s))}
      <li class="min-w-0">
        <SessionCard
          session={s}
          {now}
          {where}
          {canWrite}
          selected={sessionKey(s) === selected}
          busy={running.includes(sessionKey(s))}
          onstart={startClick}
          onstop={stopClick}
          onmemory={showMemory}
        />
      </li>
    {/each}
  </CardGrid>
{/snippet}

<h2 class="font-heading mb-3 text-lg font-bold [overflow-wrap:anywhere]">
  {filtered ? `Sessions: ${instanceName} on ${nodeName}` : "Sessions"}
</h2>
{#if allSessions.isPending}
  <CardSkeleton label="Loading sessions..." />
  <!-- A failed refresh keeps the rows that are there: the error shows only when there is no list. -->
{:else if allSessions.error && !allSessions.data}
  <Alert.Root variant="destructive"><Alert.Description>{allSessions.error.message}</Alert.Description></Alert.Root>
{:else}
  <!-- The node chips and the filter are a bar of their own, with a line between it and the list. It sticks under the header (--header-h) so it stays in view while the list scrolls. Up to 480px wide the header is hidden (--header-h is 0), so it sticks to the top there. -->
  <div
    class={"sticky z-30 mb-3 grid gap-2 border-b bg-background pt-3 pb-3 " +
      (pane ? "top-0" : "top-[max(env(safe-area-inset-top),var(--header-h))] -mx-4 px-4")}
  >
    <!-- The node and instance filters are one button each, so they take the same room for any number of nodes. They have
         a group of their own. The text filter and the filter and sort buttons are a row of their own: on a phone and in
         the narrow pane it is the second row, from the sm breakpoint it shares the line with the group. -->
    <div class="flex flex-wrap gap-2">
      {#if showNodes || showInstances}
        <div class={"flex min-w-0 gap-2 " + (pane ? "basis-full" : "basis-full sm:basis-auto")}>
          {#if showNodes}<div class={cellClass}>
              <NodeFilter {hosts} selected={nodes} {ontoggle} {onclear} />
            </div>{/if}
          {#if showInstances}<div class={cellClass}>
              <InstanceFilter
                groups={options}
                selected={active}
                ontoggle={(key) => saveInstances(toggleKey(active, key))}
                onclear={() => saveInstances([])}
              />
            </div>{/if}
        </div>
      {/if}
      <div data-search-row class={"flex min-w-0 gap-2 " + (pane ? "basis-full" : "basis-full sm:flex-1 sm:basis-0")}>
        <div class="relative min-w-0 flex-1">
          <Search
            width={18}
            height={18}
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
        <SessionFilterMenu options={listOptions} ontoggle={toggleChoice} onclear={clearFilters} />
        <SessionSortMenu
          options={listOptions}
          onsort={(sort: SortKey) => setOptions({ ...listOptions, sort })}
          ongroup={(grouped: boolean) => setOptions({ ...listOptions, grouped })}
        />
      </div>
    </div>
    <p class="text-xs text-muted-foreground" aria-live="polite">
      {narrowed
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
    <p class="text-muted-foreground">{emptyText}</p>
    {#if filterCount(listOptions) > 0}
      <Button variant="outline" size="touch" class="mt-3" onclick={clearFilters}>Clear filters</Button>
    {/if}
  {:else if filtered}
    {@render grid(shown, false)}
  {:else if flat}
    {@render grid(shown, true)}
  {:else}
    <!-- One section per node, one collapsible group per instance. The node heading shows only with more than one node.
         The line under an instance heading is on the heading element, so it stays straight under the rounded button. -->
    {#each groups as node, ni (node.id)}
      <section class="mb-5">
        {#if hosts.length > 1}
          <h3
            data-node-heading
            class="mb-2 flex items-center gap-2 text-sm font-semibold tracking-wide text-muted-foreground uppercase"
          >
            <Server width={16} height={16} aria-hidden="true" /><span class="[overflow-wrap:anywhere]">
              {node.name}
            </span>
          </h3>
        {/if}
        {#each node.instances as inst, ii (inst.key)}
          {@const open = !closed.includes(inst.key)}
          {@const panel = `${uid}-group-${ni}-${ii}`}
          <div class="mb-3">
            <svelte:element this={hosts.length > 1 ? "h4" : "h3"} class="mb-2 border-b pb-1">
              <!-- The ghost button marks an open menu with a background. A group heading is open most of the time, so
                   it keeps the background for hover only. -->
              <Button
                variant="ghost"
                size="touch"
                class="h-auto min-h-11 w-full justify-start px-1 text-left text-base whitespace-normal aria-expanded:bg-transparent hover:aria-expanded:bg-muted"
                aria-expanded={open}
                aria-controls={panel}
                onclick={() => toggleGroup(inst.key)}
              >
                {#if open}<ChevronDown width={18} height={18} aria-hidden="true" />{:else}<ChevronRight
                    width={18}
                    height={18}
                    aria-hidden="true"
                  />{/if}
                <span data-group-name class="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{inst.name}</span>
                {#if inst.running}<span data-group-running class="text-xs font-medium text-success">
                    {inst.running} running
                  </span>{/if}
                <span data-group-total class="rounded-full bg-muted px-2 text-xs text-muted-foreground tabular-nums">
                  {inst.rows.length}
                </span>
              </Button>
            </svelte:element>
            <div id={panel}>
              {#if open}{@render grid(inst.rows, false)}{/if}
            </div>
          </div>
        {/each}
      </section>
    {/each}
  {/if}
{/if}

<ConfirmDialog bind:ask />
{#if memoryOf}<ProcessTreeDialog {...memoryOf} bind:open={memoryOpen} />{/if}
