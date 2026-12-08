<script lang="ts">
  import Filter from "~icons/tabler/filter";
  import { buttonVariants } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { filterCount, type ListOptions, type StatusKey, type TypeKey } from "./listoptions";

  // The state and type filter of the Sessions list: one icon button with a menu of checkboxes. A dot on the button shows
  // that a filter is on. Within a part a row fits any checked choice. A row must fit both parts.
  let {
    options,
    ontoggle,
    onclear,
  }: {
    options: ListOptions;
    ontoggle: (part: "status" | "type", key: StatusKey | TypeKey) => void;
    onclear: () => void;
  } = $props();

  const STATUS: Array<{ key: StatusKey; label: string }> = [
    { key: "busy", label: "Busy" },
    { key: "idle", label: "Idle" },
    { key: "offline", label: "Offline" },
  ];
  const TYPE: Array<{ key: TypeKey; label: string }> = [
    { key: "remote-control", label: "Remote control" },
    { key: "server", label: "Server" },
    { key: "background", label: "Background" },
    { key: "terminal", label: "Terminal" },
    { key: "script", label: "Script" },
  ];
  const count = $derived(filterCount(options));
  const uid = $props.id();
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger
    class={buttonVariants({ variant: "outline", size: "icon-touch" }) + " relative"}
    aria-label="Filter sessions by state and type"
    aria-describedby={count > 0 ? `${uid}-state` : undefined}
    title={count > 0 ? `Filter sessions (${count} on)` : "Filter sessions"}
  >
    <Filter width={18} height={18} aria-hidden="true" />
    {#if count > 0}
      <span data-active class="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary" aria-hidden="true"></span>
      <span id="{uid}-state" class="sr-only">{count} {count === 1 ? "filter" : "filters"} on</span>
    {/if}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" collisionPadding={8} class="max-h-[60dvh] min-w-56 overflow-y-auto">
    <DropdownMenu.Group>
      <DropdownMenu.GroupHeading>Status</DropdownMenu.GroupHeading>
      {#each STATUS as choice (choice.key)}
        <DropdownMenu.CheckboxItem
          class="min-h-11"
          checked={options.status.includes(choice.key)}
          onCheckedChange={() => ontoggle("status", choice.key)}
        >
          {choice.label}
        </DropdownMenu.CheckboxItem>
      {/each}
    </DropdownMenu.Group>
    <DropdownMenu.Separator />
    <DropdownMenu.Group>
      <DropdownMenu.GroupHeading>Type</DropdownMenu.GroupHeading>
      {#each TYPE as choice (choice.key)}
        <DropdownMenu.CheckboxItem
          class="min-h-11"
          checked={options.type.includes(choice.key)}
          onCheckedChange={() => ontoggle("type", choice.key)}
        >
          {choice.label}
        </DropdownMenu.CheckboxItem>
      {/each}
    </DropdownMenu.Group>
    <DropdownMenu.Separator />
    <DropdownMenu.Item class="min-h-11" disabled={count === 0} onSelect={() => onclear()}>
      Clear filters
    </DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
