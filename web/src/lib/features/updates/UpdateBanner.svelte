<script lang="ts">
  import { resolve } from "$app/paths";
  import { Alert } from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import ArrowUp from "~icons/tabler/circle-arrow-up";
  import { isBehind, versionLabel } from "../../shared/version";
  import { cn } from "#lib/utils.js";
  import { onMount } from "svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import UpdateDialog from "./UpdateDialog.svelte";
  import NotesProbe from "./NotesProbe.svelte";
  import { gateOf, pendingRange, type Gate } from "./updategate";
  import type { ReleaseNotes } from "./api";
  import XIcon from "~icons/tabler/x-filled";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { ApiError } from "../../shared/http";
  import type { UpdateEntry } from "./api";
  import { updateHostMutation } from "./mutations";
  import { type HostInfo } from "../hosts";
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
        return { id, target, range, key: `${id}:${range?.from ?? "?"}:${target}` };
      }),
  );
  // What the probes report, by the key of the pending update. A new target has a new key, so it starts as loading.
  let results = $state<Record<string, { data?: ReleaseNotes; isError: boolean }>>({});
  const gates = $derived(
    Object.fromEntries(
      pending.map((entry) => {
        const query = results[entry.key];
        const gate: Gate = gateOf(entry.range, entry.id, { data: query?.data, isError: query?.isError ?? false });
        // A tick confirms what the page showed. Another gate or other releases need a new one.
        const releases = query?.data?.releases ?? [];
        const key = `${entry.key}:${gate}:${JSON.stringify(releases)}`;
        return [entry.id, { gate, key, releases, target: entry.target }];
      }),
    ),
  );
  // The update whose dialog is open. A new target for it closes the dialog.
  let reviewing = $state<{ id: string; target: string } | undefined>();
  const review = $derived.by(() => {
    const entry = reviewing && gates[reviewing.id];
    if (!entry || entry.target !== reviewing?.target) return undefined;
    return entry.gate === "loading" || entry.gate === "open" ? undefined : reviewing;
  });
  $effect(() => {
    if (reviewing && !review) reviewing = undefined;
  });
  const BADGES: Partial<Record<Gate, string>> = {
    review: "Breaking change",
    locked: "Manual update",
    unknown: "Notes unavailable",
  };
  // Why `Update all nodes` is off. Nothing while the notes load.
  function allBlocked(list: { id: string; name: string }[]): string | undefined {
    const named = (wanted: Gate[]) =>
      list.filter((host) => wanted.includes(gates[host.id]?.gate ?? "loading")).map((host) => host.name);
    const locked = named(["locked"]);
    if (locked.length) return `Locked: ${locked.join(", ")} needs a manual update.`;
    const flagged = named(["review", "unknown"]);
    return flagged.length ? `Review ${flagged.join(", ")} first.` : undefined;
  }

  function confirmReview() {
    const gate = review && gates[review.id]?.gate;
    if (!review || (gate !== "review" && gate !== "unknown")) return;
    const { id, target } = review;
    reviewing = undefined;
    if (id === "local") void updateHub();
    else void updateNodes([{ id, target }], true);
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

    return undefined;
  }

  async function updateHub() {
    busy = true;

    try {
      await run("local");
    } finally {
      busy = false;
    }
  }

  // `reviewed` is the one node whose steps the user just confirmed. A run over all nodes takes only unflagged ones,
  // and asks again before each, because the notes can change while it runs.
  async function updateNodes(list: { id: string; target: string }[], reviewed = false) {
    busy = true;

    try {
      for (const host of list) {
        if (!reviewed && gates[host.id]?.gate !== "open") continue;
        if (!isRunning(lastEntry(updates, host.id), new Date())) await run(host.id, host.target);
      }
    } finally {
      busy = false;
    }
  }
</script>

{#snippet action(label: string, disabled: boolean, onclick: () => void, name?: string)}
  {#if canRun}<Button
      variant="ghost"
      size="sm"
      class="h-9 w-fit px-1.5 text-primary hover:bg-primary/10 hover:text-primary"
      disabled={busy || disabled}
      aria-label={name}
      {onclick}
    >
      <ArrowUp width={16} height={16} aria-hidden="true" />{label}
    </Button>{/if}
{/snippet}

<!-- The state that the release notes give one update, and the one button that fits it. -->
{#snippet machine(id: string, run: () => void)}
  {@const label = `Update ${id === "local" ? "hub" : nameOf(id)}`}
  {@const entry = gates[id]}
  {@const gate = entry?.gate ?? "loading"}
  {@const info = pending.find((candidate) => candidate.id === id)}
  <li class="flex flex-col gap-1.5 py-3">
    <div class="flex items-center justify-between gap-2">
      <span class="min-w-0 font-medium [overflow-wrap:anywhere]">{nameOf(id)}</span>
      {#if BADGES[gate]}<Badge variant="outline" class="border-warning/50 text-warning">{BADGES[gate]}</Badge>{/if}
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-xs text-muted-foreground">
        {info?.range ? versionLabel(info.range.from) : "unknown"} → {info?.target}
      </span>
      {#if gate === "open" || gate === "loading"}
        {@render action("Update", gate === "loading", run, label)}
      {:else if entry}
        <Button
          variant="ghost"
          size="sm"
          class="h-9 w-fit px-1.5 text-primary hover:bg-primary/10 hover:text-primary"
          disabled={busy}
          onclick={() => (reviewing = { id, target: entry.target })}
        >
          {gate === "locked" || !canRun ? "See steps" : "Review and update"}
        </Button>
      {/if}
    </div>
  </li>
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
    {#if full && pending.length}
      {@const nodes = items.flatMap((item) => (item.kind === "node-update" ? item.hosts : []))}
      <ul aria-label="Pending updates" class="flex flex-col divide-y border-b px-1">
        {#if pending.some((entry) => entry.id === "local")}
          {@render machine("local", updateHub)}
        {/if}
        {#each nodes as target (target.id)}
          {@render machine(target.id, () => updateNodes([target]))}
        {/each}
      </ul>
      {#if windowsNames(nodes, hosts).length}<span class="px-1 text-xs text-muted-foreground">
          The update restarts the sessions on {windowsNames(nodes, hosts).join(", ")}.
        </span>{/if}
      {#if nodes.length > 1}
        {@const blocked = allBlocked(nodes)}
        <div class="flex flex-col items-start gap-1 px-1">
          {@render action("Update all nodes", !nodes.every((host) => gates[host.id]?.gate === "open"), () =>
            updateNodes(nodes),
          )}
          {#if canRun && blocked}<span class="text-xs text-muted-foreground">{blocked}</span>{/if}
        </div>
      {/if}
    {/if}
    <ul class="flex flex-col gap-3 px-1">
      {#each ordered.filter((item) => !full || (item.kind !== "hub-update" && item.kind !== "node-update")) as item, index (bannerKey(item) + ":" + index)}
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
          {:else if item.kind === "updating"}
            <span>Updating {item.name}{item.step ? `: ${item.step}` : "..."}</span>
            <UpdateOutput host={item.host} open={panelOpenByDefault(lastEntry(updates, item.host))} />
          {:else if item.kind === "node-update"}
            <span>Out of date: {item.hosts.map((host) => host.name).join(", ")}.</span>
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
          {:else if item.kind === "warning"}
            <span class={item.waiting ? "text-muted-foreground" : "text-destructive"}>{item.host}: {item.warning}</span>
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

{#if full && review && gates[review.id]}
  {@const entry = gates[review.id]!}
  {@const label = review.id === "local" ? "Update hub" : `Update ${nameOf(review.id)}`}
  {#key entry.key}
    <UpdateDialog
      title="Update {review.id === 'local' ? 'hub' : nameOf(review.id)} to {review.target}"
      action={label}
      gate={entry.gate}
      releases={entry.releases}
      hub={review.id === "local"}
      to={review.target}
      onconfirm={canRun ? confirmReview : undefined}
      onclose={() => (reviewing = undefined)}
    />
  {/key}
{/if}
