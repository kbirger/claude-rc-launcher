<script lang="ts">
  import ChevronDown from "~icons/tabler/chevron-down";
  import { buttonVariants } from "#lib/components/ui/button/index.js";
  import { cn } from "#lib/utils.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import type { NodeGroup } from "./sessiongroups";

  // The instances that the Sessions list shows: one button with a menu of checkboxes, like the node filter. The menu has
  // a group per node. `selected` holds `host|instance` keys. Nothing selected means all instances.
  let {
    groups,
    selected,
    ontoggle,
    onclear,
  }: { groups: NodeGroup[]; selected: string[]; ontoggle: (key: string) => void; onclear: () => void } = $props();

  const all = $derived(groups.flatMap((node) => node.instances));
  const label = $derived(
    selected.length === 0
      ? ""
      : selected.length === 1
        ? (all.find((inst) => inst.key === selected[0])?.name ?? selected[0])
        : `${selected.length} of ${all.length}`,
  );
</script>

{#if all.length > 1}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      class={cn(buttonVariants({ variant: "outline", size: "touch" }), "w-fit max-w-full justify-between")}
      aria-label="Filter by instance"
    >
      <span class="truncate">{label ? `Instances: ${label}` : "Instances"}</span>
      <ChevronDown width={18} height={18} aria-hidden="true" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="start" class="max-h-[60dvh] min-w-56 overflow-y-auto">
      <DropdownMenu.CheckboxItem class="min-h-11" checked={selected.length === 0} onCheckedChange={() => onclear()}>
        All instances
      </DropdownMenu.CheckboxItem>
      {#each groups as node (node.id)}
        <DropdownMenu.Separator />
        <DropdownMenu.Group>
          <DropdownMenu.GroupHeading class="[overflow-wrap:anywhere]">{node.name}</DropdownMenu.GroupHeading>
          {#each node.instances as inst (inst.key)}
            <DropdownMenu.CheckboxItem
              class="min-h-11"
              checked={selected.includes(inst.key)}
              onCheckedChange={() => ontoggle(inst.key)}
            >
              <span class="[overflow-wrap:anywhere]">{inst.name}</span>
            </DropdownMenu.CheckboxItem>
          {/each}
        </DropdownMenu.Group>
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/if}
