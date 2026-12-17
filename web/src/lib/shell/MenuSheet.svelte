<script lang="ts">
  import { page } from "$app/state";
  import Github from "~icons/tabler/brand-github-filled";
  import LogOut from "~icons/tabler/logout";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import Avatar from "./Avatar.svelte";
  import { getShell } from "./context";
  import { REPO_URL } from "./links";
  import { pendingGrants } from "./pending.svelte";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import ChevronDown from "~icons/tabler/chevron-down";
  import { ACCESS_HREF, isActive, navItems, type NavLink } from "./nav";

  let { open = $bindable(false) }: { open: boolean } = $props();
  const shell = getShell();
  // Only an admin approves requests and sets up SSH access. The hub refuses everyone else anyway: this hides what would be refused.
  const isAdmin = $derived(shell.can("admin"));
  const shown = $derived(navItems(isAdmin, shell.inApp));
  const pending = pendingGrants(() => isAdmin);
  // A group is open while one of its views shows. The owner can open and close it.
  const inGroup = $derived(
    shown.some((it) => "children" in it && it.children.some((child) => isActive(child, page.url.pathname))),
  );
  let groupOpen = $derived(inGroup);
</script>

{#snippet link(it: NavLink)}
  <Button
    variant={isActive(it, page.url.pathname) ? "secondary" : "ghost"}
    size="touch"
    class="justify-start"
    href={it.href}
    aria-current={isActive(it, page.url.pathname) ? "page" : undefined}
    onclick={() => (open = false)}
  >
    <it.icon width={20} height={20} aria-hidden="true" />{it.label}
    {#if it.href === ACCESS_HREF && pending.count > 0}
      <Badge data-pending-grants class="ml-auto" aria-label="{pending.count} pending requests">
        {pending.count}
      </Badge>
    {/if}
  </Button>
{/snippet}

<Sheet.Root bind:open>
  <Sheet.Content
    side="bottom"
    class="mx-auto max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border-x pb-[calc(1rem+env(safe-area-inset-bottom))]"
  >
    <Sheet.Header>
      <Sheet.Title class="flex items-center gap-2">
        {#if shell.user}<Avatar name={shell.user} email={shell.email} /><span>
            {shell.user}{#if shell.role}<span class="ml-1.5 font-normal text-muted-foreground">
                · {shell.role}
              </span>{/if}
          </span>{:else}Menu{/if}
      </Sheet.Title>
      <Sheet.Description class="sr-only">Pages and links.</Sheet.Description>
    </Sheet.Header>
    <nav class="grid gap-1 px-4" aria-label="Menu">
      {#each shown as it (it.label)}
        {#if "children" in it}
          <Collapsible.Root bind:open={() => groupOpen, (value) => (groupOpen = value)}>
            <Collapsible.Trigger>
              {#snippet child({ props })}
                <Button {...props} variant="ghost" size="touch" class="w-full justify-start">
                  <it.icon width={20} height={20} aria-hidden="true" />{it.label}
                  <ChevronDown class={["ml-auto", groupOpen && "rotate-180"]} aria-hidden="true" />
                </Button>
              {/snippet}
            </Collapsible.Trigger>
            <Collapsible.Content class="grid gap-1 pl-6">
              {#each it.children as sub (sub.href)}
                {@render link(sub)}
              {/each}
            </Collapsible.Content>
          </Collapsible.Root>
        {:else}
          {@render link(it)}
        {/if}
      {/each}
      <Button
        variant="ghost"
        size="touch"
        class="justify-start"
        externalHref={REPO_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <Github width={20} height={20} aria-hidden="true" />GitHub
      </Button>
      {#if shell.logoutUrl}
        <Button variant="ghost" size="touch" class="justify-start" externalHref={shell.logoutUrl}>
          <LogOut width={20} height={20} aria-hidden="true" />Log out
        </Button>
      {/if}
    </nav>
  </Sheet.Content>
</Sheet.Root>
