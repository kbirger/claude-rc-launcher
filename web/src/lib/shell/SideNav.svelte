<script lang="ts">
  import { page } from "$app/state";
  import Github from "@tabler/icons-svelte/icons/brand-github-filled";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getShell } from "./context";
  import { REPO_URL } from "./links";
  import { SSH_HREF, isActive, navItems } from "./nav";
  import { pendingGrants } from "./pending.svelte";

  const shell = getShell();
  const isAdmin = $derived(shell.can("admin"));
  const shown = $derived(navItems(isAdmin));
  const pending = pendingGrants(() => isAdmin);
</script>

<!-- From 1024px, the sidebar replaces the bottom bar and the menu sheet. Log out stays in the account menu of the header. -->
<nav
  aria-label="Pages"
  class="sticky top-(--header-h) hidden h-[calc(100dvh-var(--header-h))] w-48 flex-none flex-col gap-1 overflow-y-auto border-r bg-card p-3 lg:flex"
>
  {#each shown as it (it.href)}
    {@const active = isActive(it, page.url.pathname)}
    <Button
      variant={active ? "secondary" : "ghost"}
      size="touch"
      class="justify-start"
      href={it.href}
      aria-current={active ? "page" : undefined}
    >
      <it.icon size={20} aria-hidden="true" />{it.label}
      {#if it.href === SSH_HREF && pending.count > 0}
        <Badge data-pending-grants class="ml-auto" aria-label="{pending.count} pending requests">{pending.count}</Badge>
      {/if}
    </Button>
  {/each}
  <Button
    variant="ghost"
    size="touch"
    class="mt-auto justify-start"
    externalHref={REPO_URL}
    target="_blank"
    rel="noopener noreferrer"
  >
    <Github size={20} aria-hidden="true" />GitHub
  </Button>
</nav>
