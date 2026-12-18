<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import ChevronDown from "~icons/tabler/chevron-down";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import { useQueryClient } from "@tanstack/svelte-query";
  import Github from "~icons/tabler/brand-github-filled";
  import IconRefresh from "~icons/tabler/refresh";
  import LogOut from "~icons/tabler/logout";
  import IconSelector from "~icons/tabler/selector";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import Logo from "../shared/ui/Logo.svelte";
  import Avatar from "./Avatar.svelte";
  import { getShell } from "./context";
  import { REPO_URL } from "./links";
  import { ACCESS_HREF, APPEARANCE_HREF, isActive, navItems } from "./nav";
  import { pendingGrants } from "./pending.svelte";
  import { refreshWithMinimum } from "./refresh";

  const shell = getShell();
  const client = useQueryClient();
  const isAdmin = $derived(shell.can("admin"));
  const shown = $derived(navItems(isAdmin, shell.inApp));
  const pending = pendingGrants(() => isAdmin);
  const sidebar = Sidebar.useSidebar();
  // A group is open while one of its views shows. The owner can open and close it.
  const inGroup = $derived(
    shown.some((it) => "children" in it && it.children.some((child) => isActive(child, page.url.pathname))),
  );
  let groupOpen = $derived(inGroup);

  // The icon-only sidebar has no room for sub-entries, so the group button goes to its first view.
  function toggleGroup(value: boolean) {
    if (sidebar.state === "collapsed") void goto(APPEARANCE_HREF);
    else groupOpen = value;
  }
  let busy = $state(false);

  // The same refresh as pull to refresh. A click while a refresh runs does nothing.
  async function refresh() {
    if (busy) return;
    busy = true;

    try {
      await refreshWithMinimum(client);
    } finally {
      busy = false;
    }
  }
</script>

<!-- From 1024px, this sidebar replaces the top bar, the bottom bar and the menu sheet. Below that, this wrapper hides
     it, so the shadcn files keep their own md breakpoint. From 1024px the wrapper adds no box of its own (contents). -->
<div class="hidden lg:contents">
  <Sidebar.Root collapsible="icon" aria-label="Pages">
    <Sidebar.Header>
      <div class="flex items-center gap-2 group-data-[collapsible=icon]:justify-center">
        <a
          class="flex size-8 flex-none items-center justify-center rounded-lg group-data-[collapsible=icon]:hidden"
          href={resolve("/sessions")}
          aria-label="Claude RC: home"
        >
          <Logo />
        </a>
        <Sidebar.Trigger class="ml-auto group-data-[collapsible=icon]:ml-0" />
      </div>
    </Sidebar.Header>
    <Sidebar.Content>
      <Sidebar.Group>
        <Sidebar.Menu>
          {#each shown as it (it.label)}
            {#if "children" in it}
              <Collapsible.Root bind:open={() => groupOpen, toggleGroup}>
                <Sidebar.MenuItem>
                  <Collapsible.Trigger>
                    {#snippet child({ props })}
                      <Sidebar.MenuButton
                        {...props}
                        isActive={inGroup && sidebar.state === "collapsed"}
                        tooltipContent={it.label}
                        aria-label={it.label}
                      >
                        <it.icon width={20} height={20} aria-hidden="true" />
                        <span>{it.label}</span>
                        <ChevronDown
                          class={["ml-auto group-data-[collapsible=icon]:hidden", groupOpen && "rotate-180"]}
                          aria-hidden="true"
                        />
                      </Sidebar.MenuButton>
                    {/snippet}
                  </Collapsible.Trigger>
                  <Collapsible.Content>
                    <Sidebar.MenuSub>
                      {#each it.children as sub (sub.href)}
                        {@const active = isActive(sub, page.url.pathname)}
                        <Sidebar.MenuSubItem>
                          <Sidebar.MenuSubButton isActive={active}>
                            {#snippet child({ props })}
                              <a {...props} href={sub.href} aria-current={active ? "page" : undefined}>
                                <sub.icon aria-hidden="true" />
                                <span>{sub.label}</span>
                              </a>
                            {/snippet}
                          </Sidebar.MenuSubButton>
                        </Sidebar.MenuSubItem>
                      {/each}
                    </Sidebar.MenuSub>
                  </Collapsible.Content>
                </Sidebar.MenuItem>
              </Collapsible.Root>
            {:else}
              {@const active = isActive(it, page.url.pathname)}
              <Sidebar.MenuItem>
                <Sidebar.MenuButton isActive={active} tooltipContent={it.label}>
                  {#snippet child({ props })}
                    <a {...props} href={it.href} aria-current={active ? "page" : undefined}>
                      <it.icon width={20} height={20} aria-hidden="true" />
                      <span>{it.label}</span>
                    </a>
                  {/snippet}
                </Sidebar.MenuButton>
                {#if it.href === ACCESS_HREF && pending.count > 0}
                  <Sidebar.MenuBadge aria-label="{pending.count} pending requests">{pending.count}</Sidebar.MenuBadge>
                {/if}
              </Sidebar.MenuItem>
            {/if}
          {/each}
        </Sidebar.Menu>
      </Sidebar.Group>
    </Sidebar.Content>
    <Sidebar.Footer>
      <Sidebar.Menu>
        <Sidebar.MenuItem>
          <Sidebar.MenuButton tooltipContent="Refresh" aria-label="Refresh" disabled={busy} onclick={refresh}>
            <IconRefresh
              width={20}
              height={20}
              aria-hidden="true"
              class={busy ? "animate-spin motion-reduce:animate-none" : undefined}
            />
            <span>Refresh</span>
          </Sidebar.MenuButton>
        </Sidebar.MenuItem>
        <Sidebar.MenuItem>
          <Sidebar.MenuButton tooltipContent="GitHub">
            {#snippet child({ props })}
              <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- an external address, not a route of this app -->
              <a {...props} href={REPO_URL} target="_blank" rel="noopener noreferrer">
                <Github width={20} height={20} aria-hidden="true" />
                <span>GitHub</span>
              </a>
            {/snippet}
          </Sidebar.MenuButton>
        </Sidebar.MenuItem>
        <Sidebar.MenuItem>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Sidebar.MenuButton
                  {...props}
                  size="lg"
                  class="data-open:bg-sidebar-accent data-open:text-sidebar-accent-foreground"
                  aria-label={`Account menu${shell.user ? `: ${shell.user}` : ""}`}
                >
                  <Avatar name={shell.user} email={shell.email} size={28} />
                  <span class="grid flex-1 text-left text-sm leading-tight">
                    <span class="truncate font-medium">{shell.user}</span>
                    <span class="truncate text-xs text-muted-foreground">{shell.role}</span>
                  </span>
                  <IconSelector width={16} height={16} aria-hidden="true" class="ml-auto" />
                </Sidebar.MenuButton>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content side="right" align="end" class="w-auto min-w-40">
              {#if shell.user}
                <DropdownMenu.Label class="font-normal">
                  {shell.user}{#if shell.role}<span class="ml-1.5 text-muted-foreground">· {shell.role}</span>{/if}
                </DropdownMenu.Label>
                {#if shell.logoutUrl}<DropdownMenu.Separator />{/if}
              {/if}
              {#if shell.logoutUrl}
                {@const logoutUrl = shell.logoutUrl}
                <DropdownMenu.Item class="min-h-11">
                  {#snippet child({ props })}
                    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- the logout address of the hub, not a route of this app -->
                    <a {...props} href={logoutUrl}>
                      <LogOut width={20} height={20} aria-hidden="true" />Log out
                    </a>
                  {/snippet}
                </DropdownMenu.Item>
              {/if}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        </Sidebar.MenuItem>
      </Sidebar.Menu>
    </Sidebar.Footer>
    <Sidebar.Rail />
  </Sidebar.Root>
</div>
