<script lang="ts">
  import { resolve } from "$app/paths";
  import { Alert } from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import ArrowUp from "~icons/tabler/circle-arrow-up";
  import { isBehind, versionLabel } from "../../shared/version";
  import { cn } from "#lib/utils.js";
  import { onMount } from "svelte";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import NotesList from "./NotesList.svelte";
  import NotesProbe from "./NotesProbe.svelte";
  import { combineGates, gateOf, pendingRange, type Gate } from "./updategate";
  import type { ReleaseNotes } from "./api";
  import XIcon from "~icons/tabler/x-filled";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { ApiError } from "../../shared/http";
  import type { UpdateEntry } from "./api";
  import { updateHostMutation } from "./mutations";
  import { versionsText, type HostInfo } from "../hosts";
  import { releasePageUrl } from "./releasenotes";
  import UpdateOutput from "./UpdateOutput.svelte";
  import { panelOpenByDefault } from "./updateoutput";
  import { windowsNames } from "./updatewarn";
  import {
    bannerKey,
    bannerModel,
    isRunning,
    lastEntry,
    mergeCallErrors,
    pruneCallErrors,
    type BannerItem,
    type CallError,
  } from "./updatebanner";

  // The short form (default) is the notice on the other pages: it has one link to the Updates page. There, `full` shows
  // the whole panel with the version table, and the release notes of each pending update decide if its button works.
  // `onrun` replaces the update call (the temporary mock on the Updates page uses it so that no real update runs).
  let {
    hosts,
    updates,
    latestError,
    full = false,
    canRun = true,
    onrun,
  }: {
    hosts: HostInfo[];
    updates: UpdateEntry[];
    latestError: boolean;
    full?: boolean;
    /** False hides the update buttons: the hub only lets an admin update. */ canRun?: boolean;
    onrun?: (id: string, release?: string) => void;
  } = $props();
  let dismissed = $state("");

  const client = useQueryClient();
  const update = createMutation(() => updateHostMutation(client));
  let busy = $state(false);
  // Errors of update calls made from this page, by host name; they stay until the next call for that host succeeds.
  let callErrors = $state<Record<string, CallError>>({});
  let now = $state(new Date());

  onMount(() => {
    const timer = setInterval(() => (now = new Date()), 30_000);
    return () => clearInterval(timer);
  });

  const nameOf = (id: string) => hosts.find((host) => host.id === id)?.name ?? id;
  const items = $derived<BannerItem[]>(mergeCallErrors(bannerModel({ hosts, updates, latestError, now }), callErrors));
  $effect(() => {
    const next = pruneCallErrors(callErrors, hosts, updates, now);
    if (Object.keys(next).length !== Object.keys(callErrors).length) callErrors = next;
  });
  // The notice about a local hub build is the first line; the rest keep their order.
  const ordered = $derived([
    ...items.filter((item) => item.kind === "hub-local-build"),
    ...items.filter((item) => item.kind !== "hub-local-build"),
  ]);
  // The latest release is the same for every machine, so it is shown once.
  const latest = $derived(
    hosts.find((host) => host.id === "local")?.target ?? hosts.find((host) => host.target)?.target,
  );
  const key = $derived(items.map(bannerKey).join("|"));
  const actionable = $derived(
    items.some(
      (item) =>
        item.kind !== "latest-unknown" &&
        item.kind !== "hub-local-build" &&
        item.kind !== "updating" &&
        item.kind !== "nodes-after-hub",
    ),
  );

  // Every pending update with the versions that it moves between. Only the full panel needs their release notes.
  const pending = $derived(
    items
      .flatMap((item) => {
        if (item.kind === "hub-update") return [{ id: "local", target: item.target }];
        return item.kind === "node-update" ? item.hosts : [];
      })
      .map(({ id, target }) => {
        const host = hosts.find((candidate) => candidate.id === id);
        const range = host && pendingRange(host, target);
        return { id, range, key: `${id}:${range?.from ?? "?"}:${target}` };
      }),
  );
  // What the probes report, by the key of the pending update. A new target has a new key, so it starts as loading.
  let results = $state<Record<string, { data?: ReleaseNotes; isError: boolean }>>({});
  // The ticks of "I read the steps". They are not saved, and a new target has a new key.
  let ticks = $state<Record<string, boolean>>({});
  const gates = $derived(
    Object.fromEntries(
      pending.map((entry) => {
        const query = results[entry.key];
        const gate: Gate = gateOf(entry.range, { data: query?.data, isError: query?.isError ?? false });
        // A tick confirms what the page showed. Another gate or other releases need a new one.
        const releases = query?.data?.releases ?? [];
        const key = `${entry.key}:${gate}:${releases.map((release) => release.version).join(",")}`;
        return [entry.id, { gate, key, releases }];
      }),
    ),
  );
  function allowed(id: string): boolean {
    const entry = gates[id];
    if (!entry) return false;
    if (entry.gate === "open") return true;
    return (entry.gate === "review" || entry.gate === "unknown") && ticks[entry.key] === true;
  }

  async function run(id: string, release?: string) {
    if (onrun) return onrun(id, release);
    const name = nameOf(id);

    try {
      await update.mutateAsync({ host: id, release });
      delete callErrors[name];
    } catch (error) {
      // The hub answers 202 and then restarts: a lost connection right after the hub call is expected.
      if (id === "local" && !(error instanceof ApiError)) delete callErrors[name];
      else callErrors[name] = { error: error instanceof Error ? error.message : String(error), at: Date.now() };
    }
  }

  async function updateHub() {
    busy = true;

    try {
      await run("local");
    } finally {
      busy = false;
    }
  }

  async function updateNodes(list: { id: string; target: string }[]) {
    busy = true;

    try {
      for (const host of list) if (!isRunning(lastEntry(updates, host.id), new Date())) await run(host.id, host.target);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet action(label: string, disabled: boolean, onclick: () => void)}
  {#if canRun}<Button
      variant="ghost"
      size="sm"
      class="h-9 w-fit px-1.5 text-primary hover:bg-primary/10 hover:text-primary"
      disabled={busy || disabled}
      {onclick}
    >
      <ArrowUp width={16} height={16} aria-hidden="true" />{label}
    </Button>{/if}
{/snippet}

<!-- What the release notes ask of the user before the button of this update works. -->
{#snippet gateInfo(id: string)}
  {@const entry = gates[id]}
  {#if entry && entry.gate !== "open"}
    <div class="flex w-full flex-col gap-2">
      {#if entry.gate === "loading"}
        <span class="text-xs text-muted-foreground">Loading the release notes...</span>
      {:else if entry.gate === "unknown"}
        <span class="text-xs text-warning">The release notes are not available. Read them before you update.</span>
      {:else}
        <span class="text-xs text-warning">
          {#if entry.gate === "locked"}
            This update needs manual steps. Read them below, then run <code>claude-rc node update</code> on that machine.
          {:else}
            This update has breaking changes. Read the steps below.
          {/if}
        </span>
        <div class="grid max-h-64 w-full gap-3 overflow-y-auto"><NotesList releases={entry.releases} /></div>
      {/if}
      {#if canRun && (entry.gate === "review" || entry.gate === "unknown")}
        <div class="flex items-center gap-2">
          <Checkbox
            id="read-{id}"
            bind:checked={() => ticks[entry.key] === true, (value) => (ticks[entry.key] = value)}
          />
          <Label for="read-{id}">I read the steps</Label>
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#if full}
  {#each pending as entry (entry.key)}
    {#if entry.range}<NotesProbe range={entry.range} onresult={(result) => (results[entry.key] = result)} />{/if}
  {/each}
{/if}

{#if full || (items.length && dismissed !== key)}
  <Alert role={actionable ? "alert" : "status"} aria-label="Updates" class="flex flex-col gap-2 p-2 pt-1">
    <div class="flex items-center justify-between gap-2 pl-1">
      <h2 class="font-heading text-sm font-semibold">
        {#if full}Updates{:else}<a href={resolve("/updates")}>Updates</a>{/if}
      </h2>
      {#if !full}<Button
          variant="ghost"
          size="icon-sm"
          class="text-muted-foreground"
          aria-label="Dismiss"
          title="Dismiss"
          onclick={() => (dismissed = key)}
        >
          <XIcon width={18} height={18} aria-hidden="true" />
        </Button>{/if}
    </div>
    <ul class="flex flex-col gap-3 px-1">
      {#each ordered as item, index (bannerKey(item) + ":" + index)}
        <li
          class={cn(
            "flex flex-col items-start gap-1",
            item.kind !== "latest-unknown" &&
              item.kind !== "hub-local-build" &&
              item.kind !== "updating" &&
              "border-l-3 border-warning pl-2",
          )}
        >
          {#if item.kind === "hub-update"}
            <span>The hub is out of date. Latest release: {item.target}.</span>
            {#if full}
              {@render gateInfo("local")}
              {@render action("Update hub", !allowed("local"), updateHub)}
            {/if}
          {:else if item.kind === "updating"}
            <span>Updating {item.name}{item.step ? `: ${item.step}` : "..."}</span>
            <UpdateOutput host={item.host} open={panelOpenByDefault(lastEntry(updates, item.host))} />
          {:else if item.kind === "node-update"}
            {#if full}
              <!-- One row for each node, so that every out-of-date node shows with its own versions and its own button. -->
              <span>Out of date nodes:</span>
              <ul class="flex w-full flex-col gap-1">
                {#each item.hosts as target (target.id)}
                  {@const hostInfo = hosts.find((host) => host.id === target.id)}
                  <li class="flex flex-wrap items-center justify-between gap-x-3">
                    <span class="min-w-0 [overflow-wrap:anywhere]">
                      {target.name}{#if hostInfo}<span class="text-xs text-muted-foreground">
                          · {versionsText(hostInfo)}
                        </span>{/if}
                    </span>
                    {@render gateInfo(target.id)}
                    {#if canRun}<Button
                        variant="ghost"
                        size="sm"
                        class="h-9 w-fit px-1.5 text-primary hover:bg-primary/10 hover:text-primary"
                        disabled={busy || !allowed(target.id)}
                        onclick={() => updateNodes([target])}
                      >
                        <ArrowUp width={16} height={16} aria-hidden="true" />Update to {target.target}
                      </Button>{/if}
                  </li>
                {/each}
              </ul>
              {#if windowsNames(item.hosts, hosts).length}<span class="text-xs text-muted-foreground">
                  The update restarts the sessions on {windowsNames(item.hosts, hosts).join(", ")}.
                </span>{/if}
              {#if item.hosts.length > 1}
                {@const all = combineGates(item.hosts.map((host) => gates[host.id]?.gate ?? "loading"))}
                {@render action(
                  "Update all nodes",
                  all === "locked" || all === "loading" || !item.hosts.every((host) => allowed(host.id)),
                  () => updateNodes(item.hosts),
                )}
              {/if}
            {:else}
              <span>Out of date: {item.hosts.map((host) => host.name).join(", ")}.</span>
            {/if}
          {:else if item.kind === "nodes-after-hub"}
            <span class="text-muted-foreground">
              Also behind the latest release: {item.hosts.join(", ")}. Update the hub first, then these nodes.
            </span>
          {:else if item.kind === "hub-local-build"}
            <span class="text-muted-foreground">
              The hub runs an unversioned build, so it is not compared with the latest release.
            </span>
          {:else if item.kind === "by-hand"}
            <span>{item.host}: {item.message}.</span>
          {:else if item.kind === "offline-after-hub-update"}
            <span>The hub was just updated. Offline now: {item.hosts.join(", ")}. They may still be restarting.</span>
          {:else if item.kind === "reinstall-service"}
            <span>
              {item.hosts.join(", ")}: the service definition is older than this version needs. Run install.ps1 again on
              that machine.
            </span>
          {:else if item.kind === "failed"}
            <span>Update of {item.host} failed: {item.error}</span>
            {#if item.id}<UpdateOutput host={item.id} open={panelOpenByDefault(lastEntry(updates, item.id))} />{/if}
          {:else}
            <span class="text-muted-foreground">Could not check for the latest release.</span>
          {/if}
        </li>
      {/each}
    </ul>
    {#if !full && canRun && items.some((item) => item.kind === "hub-update" || item.kind === "node-update")}
      <Button
        variant="ghost"
        size="sm"
        class="h-9 w-fit px-1.5 text-primary hover:bg-primary/10 hover:text-primary"
        href={resolve("/updates")}
      >
        <ArrowUp width={16} height={16} aria-hidden="true" />View updates
      </Button>
    {/if}
    {#if full && items.length === 0}<p class="px-1 text-muted-foreground">Everything is up to date.</p>{/if}
    {#if full && latest}<p class="px-1 text-xs text-muted-foreground">
        Latest release: {latest}
        <a
          class="text-primary underline-offset-4 hover:underline"
          href={releasePageUrl(latest)}
          target="_blank"
          rel="noreferrer external"
        >
          Release notes
        </a>
      </p>{/if}
    <!-- The versions of every machine as it reports them: a local build shows its full version (release, branch, commit). -->
    {#if full}
      <Table.Root class="w-full text-xs">
        <Table.Header>
          <Table.Row>
            <Table.Head>Node</Table.Head>
            <Table.Head>Service</Table.Head>
            <Table.Head>CLI</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each hosts as host (host.id)}
            <Table.Row>
              <Table.Cell class="align-top">{host.name}</Table.Cell>
              {#if host.status === "ok"}
                <Table.Cell
                  class={cn(
                    "align-top whitespace-normal [overflow-wrap:anywhere]",
                    isBehind(host.version, latest) && "text-warning",
                  )}
                >
                  {host.version === undefined ? "unknown" : versionLabel(host.version)}
                </Table.Cell>
                <Table.Cell
                  class={cn("align-top whitespace-nowrap", isBehind(host.clientVersion, latest) && "text-warning")}
                >
                  {host.clientVersion === undefined
                    ? host.noClient
                      ? "none"
                      : "not reported"
                    : versionLabel(host.clientVersion)}
                </Table.Cell>
              {:else}
                <Table.Cell colspan={2} class="align-top">{host.status}</Table.Cell>
              {/if}
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    {/if}
  </Alert>
{/if}
