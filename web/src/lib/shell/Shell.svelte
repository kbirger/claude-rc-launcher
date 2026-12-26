<script lang="ts">
  import { onMount } from "svelte";
  import LogOut from "~icons/tabler/logout";
  import type { Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import { page, updated } from "$app/state";
  import Logo from "../shared/ui/Logo.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { can, logoutUrlOf, meQuery } from "../features/auth";
  import { connectEvents } from "../realtime/events";
  import {
    hostsQuery,
    pruneNodes,
    readNodes,
    selectionAfter,
    sessionHosts,
    toggleNode,
    writeNodes,
    type HostInfo,
  } from "../features/hosts";
  import { UpdateBanner, busyReason, lastEntry, latestQuery, reloadDecision, updatesQuery } from "../features/updates";
  import { startInstanceMutation, type StartArgs } from "../features/instances";
  import { NewDialog, startErrorAction } from "../features/new-instance";
  import PushRepairBanner from "../features/push/PushRepairBanner.svelte";
  import { inAppShell } from "../shared/appshell";
  import StepReturnBar from "./StepReturnBar.svelte";
  import { createStartFlow } from "../startflow.svelte";
  import ActionIcon from "../shared/ui/ActionIcon.svelte";
  import BottomNav from "./BottomNav.svelte";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import AppSidebar from "./AppSidebar.svelte";
  import { readSidebarOpen, writeSidebarOpen } from "./sidebarstate";
  import RefreshButton from "./RefreshButton.svelte";
  import PullToRefresh from "./PullToRefresh.svelte";
  import RefreshBar from "./RefreshBar.svelte";
  import { columnClass } from "./width";
  import { setShell } from "./context";
  import Avatar from "./Avatar.svelte";

  const HOST_KEY = "claude-rc-host";

  // sessionStorage can be missing or throw (private windows, blocked storage); the UI must work without it.
  function remembered(): string {
    try {
      return sessionStorage.getItem(HOST_KEY) ?? "local";
    } catch {
      return "local";
    }
  }
  function remember(id: string) {
    try {
      sessionStorage.setItem(HOST_KEY, id);
    } catch {
      // The storage can be blocked. Then the host is not remembered.
    }
  }

  let { children }: { children: Snippet } = $props();

  // The sidebar (from 1024px) is open or collapsed to icons. The choice is kept in localStorage.
  let sidebarOpen = $state(readSidebarOpen());

  const client = useQueryClient();
  const meQ = createQuery(meQuery);
  // Inside the Android app shell the app owns the login and the notifications.
  const inApp = inAppShell();
  const logoutUrl = $derived(inApp ? undefined : logoutUrlOf(meQ.data));
  const hostsQ = createQuery(hostsQuery);
  const latestQ = createQuery(latestQuery);
  const updatesQ = createQuery(updatesQuery);
  const hosts = $derived<HostInfo[]>(hostsQ.data ?? [{ id: "local", name: "local", status: "ok" }]);
  const workHosts = $derived(sessionHosts(hosts));
  const flow = createStartFlow(remembered());
  let now = $state(new Date());

  // The start lives here, not in the dialog, so it outlives the dialog. The callbacks sit on the options, not on mutate():
  // each start keeps the options (and so the host) it was built with, even when another start or a host switch follows.
  const startM = createMutation(() => {
    const host = flow.selected;
    return {
      ...startInstanceMutation(host),
      // Awaited by the mutation, so the pending row stays until the list has the new instance.
      onSuccess: () => client.invalidateQueries({ queryKey: ["instances", host] }),
      onError: (caught: unknown, args: StartArgs) =>
        flow.startFailed(host, startErrorAction(caught, { path: args.path, user: args.user ?? "" }), args),
    };
  });

  function startNew(args: StartArgs) {
    flow.startNew();
    startM.mutate(args);
  }

  // The page code only changes with a reload. When the hub runs another version than the one that served this page, or
  // when this page's own build is not the one the hub serves, reload (or ask, while the New dialog is open).
  // The second check catches a page that the browser took from its cache (Back from another site, a restored app window):
  // it runs old code, but its first answer from the hub already has the new version, so the first check never fires.
  // SvelteKit's `updated` compares this build with /_app/version.json. SvelteKit checks it again on focus and when the
  // page becomes visible. The page checks it at the first hub answer and on each new hub version.
  let loadedVersion: string | undefined;
  let reloadBar = $state(false);
  const hubVersion = $derived(hostsQ.data?.find((entry) => entry.id === "local")?.version);
  $effect(() => {
    if (hubVersion) void updated.check();
  });
  function reloadPage(outdated: boolean, current: string | undefined) {
    console.info(
      outdated
        ? "[claude-rc] this page runs an old build of the web app: reloading"
        : `[claude-rc] the hub runs ${current}, this page was loaded from ${loadedVersion}: reloading`,
    );
    sessionStorage.setItem("claude-rc:reload", String(Date.now()));
    location.reload();
  }

  $effect(() => {
    const current = hubVersion;
    const outdated = updated.current;
    if (reloadBar) return;

    if (current && loadedVersion === undefined) loadedVersion = current;

    const last = Number(sessionStorage.getItem("claude-rc:reload") ?? 0);
    const decision = reloadDecision({
      loaded: loadedVersion,
      current,
      outdated,
      dialogOpen: flow.showNew,
      lastReloadAt: last,
      now: Date.now(),
    });
    if (decision === "bar") reloadBar = true;
    if (decision === "reload") reloadPage(outdated, current);
  });
  const selectedBusy = $derived(
    busyReason(
      hosts.find((entry) => entry.id === flow.selected),
      lastEntry(updatesQ.data ?? [], flow.selected),
      now,
    ),
  );

  // A remembered or previously selected host that is gone falls back to local, or to the first node when the hub runs no
  // sessions. One that is restarting or offline stays.
  $effect(() => {
    if (!hostsQ.data) return;
    flow.fallback(selectionAfter(hostsQ.data, flow.selected));
  });

  // The nodes that the views show: kept for the tab, and a node that is gone from the host list leaves the selection.
  let nodes = $state<string[]>(readNodes());
  function setNodes(ids: string[]) {
    nodes = ids;
    writeNodes(ids);
  }
  $effect(() => {
    if (!hostsQ.data) return;
    const pruned = pruneNodes(nodes, workHosts);
    if (pruned.length !== nodes.length) setNodes(pruned);
  });

  // The node of a new instance. The dialog restarts for the new node (it is keyed by it), so its node field comes first.
  function pickHost(id: string) {
    flow.pick(id);
    remember(id);
  }

  setShell({
    flow,
    get hosts() {
      return hosts;
    },
    get sessionHosts() {
      return workHosts;
    },
    get hostsLoading() {
      return hostsQ.isPending;
    },
    get updates() {
      return updatesQ.data ?? [];
    },
    get now() {
      return now;
    },
    get user() {
      return meQ.data?.name ?? "";
    },
    get email() {
      return meQ.data?.email;
    },
    get role() {
      return meQ.data ? (meQ.data.role ?? "read") : "";
    },
    get logoutUrl() {
      return logoutUrl;
    },
    inApp,
    // While the user loads, the role is unknown and every control shows. The hub still refuses what the role cannot do.
    can: (need) => can(meQ.data?.role, need, meQ.data !== undefined),
    nodes: {
      // Only nodes that exist count. While the host list loads, or if it fails, a saved choice of another node must not empty the views.
      get selected() {
        return pruneNodes(nodes, workHosts);
      },
      toggle: (id) => setNodes(toggleNode(pruneNodes(nodes, workHosts), id)),
      clear: () => setNodes([]),
    },
    get latestError() {
      return latestQ.isError;
    },
  });

  onMount(() => {
    const timer = setInterval(() => (now = new Date()), 30_000);
    const stop = connectEvents({ client });

    return () => {
      clearInterval(timer);
      stop();
    };
  });
</script>

<!-- The sidebar is 12rem wide (shadcn: 16rem), so four card columns still fit at 1680px. The width comes from here, so the
     shadcn files stay as they are. -->
<Sidebar.Provider
  style="--sidebar-width: 12rem"
  bind:open={
    () => sidebarOpen,
    (value) => {
      sidebarOpen = value;
      writeSidebarOpen(value);
    }
  }
>
  <AppSidebar />
  <Sidebar.Inset class="min-w-0">
    <!-- Up to 480px wide the header is hidden (Tailwind max-[481px] is width < 481px, the same edge as --header-h): the bottom bar has Sessions, and the menu sheet has the name and Log out. The refresh bar moves to the top of the screen. From 1024px there is no header (the sidebar has Refresh and the account), so the bar sits at the top edge again. -->
    <div class="sticky top-0 z-40 h-0 min-[481px]:max-lg:hidden"><div class="relative h-0.5"><RefreshBar /></div></div>
    <header
      class="sticky top-0 z-40 flex h-(--header-h) items-center gap-3 border-b bg-card px-4 py-2 max-[481px]:hidden lg:hidden"
    >
      <h1 class="flex min-h-0 min-w-11 flex-none flex-col items-center self-stretch">
        <a
          class="flex min-h-0 min-w-11 flex-[1_1_0] flex-col items-center rounded-lg"
          href={resolve("/sessions")}
          aria-label="Claude RC: home"
        >
          <Logo />
        </a>
      </h1>
      <RefreshButton />
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          class="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg text-[0.9rem] text-muted-foreground"
          aria-label={`Account menu${meQ.data?.name ? `: ${meQ.data.name}` : ""}`}
        >
          <Avatar name={meQ.data?.name ?? ""} email={meQ.data?.email} size={28} />
          <span class="hidden truncate min-[481px]:inline">{meQ.data?.name ?? ""}</span>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-auto min-w-40">
          {#if meQ.data?.name}
            <DropdownMenu.Label class="font-normal">
              {meQ.data.name}{#if meQ.data.role}<span class="ml-1.5 text-muted-foreground">· {meQ.data.role}</span>{/if}
            </DropdownMenu.Label>
            {#if logoutUrl}<DropdownMenu.Separator />{/if}
          {/if}
          {#if logoutUrl}
            <DropdownMenu.Item class="min-h-11" onSelect={() => (location.href = logoutUrl)}>
              <LogOut width={20} height={20} aria-hidden="true" />Log out
            </DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <RefreshBar />
    </header>
    <div class="min-w-0 flex-1">
      <div class={columnClass(page.data.width)}>
        {#if reloadBar}
          <Alert.Root role="status" class="border-l-[3px] border-l-warning">
            <Alert.Description class="text-foreground">
              The hub was updated. Reload to get the new page.
            </Alert.Description>
            <Alert.Action class="top-1/2 -translate-y-1/2">
              <Button size="icon-touch" aria-label="Reload" title="Reload" onclick={() => location.reload()}>
                <ActionIcon name="refresh" />
              </Button>
            </Alert.Action>
          </Alert.Root>
        {/if}
        <!-- The Updates page shows the whole panel itself. Only an admin can act on an update, so everyone else gets the small
       indicators (the arrow in the host picker, the node list) and no banner. -->
        <StepReturnBar />
        {#if !inApp}
          <!-- Only once the user is known: the push routes need a login. -->
          <PushRepairBanner signedIn={meQ.data !== undefined} />
        {/if}
        {#if page.url.pathname !== "/updates" && can(meQ.data?.role, "admin", meQ.data !== undefined)}
          <UpdateBanner {hosts} updates={updatesQ.data ?? []} latestError={latestQ.isError} />
        {/if}
        <!-- The Sidebar.Inset around the page is the main landmark. -->
        <div>
          {@render children()}
        </div>
      </div>
    </div>
  </Sidebar.Inset>
</Sidebar.Provider>
<BottomNav />
<PullToRefresh />
{#if flow.showNew}
  {#key flow.selected}
    <NewDialog
      host={flow.selected}
      hosts={workHosts}
      onhost={pickHost}
      busyReason={selectedBusy}
      initial={flow.newInitial}
      onclose={() => flow.closeNew()}
      onstart={startNew}
      canChooseUser={can(meQ.data?.role, "admin", meQ.data !== undefined)}
      canSignInGitHub={can(meQ.data?.role, "admin", meQ.data !== undefined)}
    />
  {/key}
{/if}
