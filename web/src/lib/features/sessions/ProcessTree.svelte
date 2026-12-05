<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import ChevronDown from "~icons/tabler/chevron-down";
  import ChevronRight from "~icons/tabler/chevron-right";
  import { formatMemory } from "../../shared/memory";
  import type { TreeItem } from "./processorder";

  // `closed`: the pids of the closed branches. A branch is open without one. `onopen` changes it.
  type Props = { items: TreeItem[]; closed: ReadonlySet<number>; onopen: (pid: number, open: boolean) => void };
  let { items, closed, onopen }: Props = $props();

  // Deeper rows keep this indent, so that the name keeps some width on a phone.
  const MAX_INDENT = 6;
</script>

{#snippet line(item: TreeItem)}
  <div class="min-w-0 flex-1 py-1">
    <div class="truncate">{item.name}</div>
    {#if item.target}
      <div class="truncate text-xs text-muted-foreground" title={item.target}>{item.target}</div>
    {/if}
  </div>
  <span class="w-16 flex-none text-right tabular-nums">{formatMemory(item.bytes)}</span>
  <span class="w-16 flex-none text-right tabular-nums">{formatMemory(item.total)}</span>
{/snippet}

{#snippet level(list: TreeItem[], depth: number)}
  <ul class="min-w-0">
    {#each list as item (item.pid)}
      <li class="min-w-0">
        {#if item.children.length}
          {@const open = !closed.has(item.pid)}
          <Collapsible.Root {open} onOpenChange={(next) => onopen(item.pid, next)}>
            <div class="flex min-w-0 items-center gap-2" data-process={item.pid}>
              <div
                class="flex min-w-0 flex-1 items-center gap-2"
                style:padding-left="{Math.min(depth, MAX_INDENT) * 0.75}rem"
              >
                <Collapsible.Trigger>
                  {#snippet child({ props })}
                    <Button {...props} variant="ghost" size="icon-sm" aria-label="Processes of {item.name} {item.pid}">
                      {#if open}<ChevronDown aria-hidden="true" />{:else}<ChevronRight aria-hidden="true" />{/if}
                    </Button>
                  {/snippet}
                </Collapsible.Trigger>
                {@render line(item)}
              </div>
            </div>
            <Collapsible.Content>
              {#if open}{@render level(item.children, depth + 1)}{/if}
            </Collapsible.Content>
          </Collapsible.Root>
        {:else}
          <div class="flex min-w-0 items-center gap-2" data-process={item.pid}>
            <div
              class="flex min-w-0 flex-1 items-center gap-2"
              style:padding-left="{Math.min(depth, MAX_INDENT) * 0.75}rem"
            >
              <!-- The room of the button (icon-sm is size-7), so that the names of one level line up. -->
              <span class="w-7 flex-none" aria-hidden="true"></span>
              {@render line(item)}
            </div>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{@render level(items, 0)}
