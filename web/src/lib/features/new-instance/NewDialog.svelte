<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Breadcrumb from "#lib/components/ui/breadcrumb/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as Empty from "#lib/components/ui/empty/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Item from "#lib/components/ui/item/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { untrack } from "svelte";
  import Lock from "~icons/tabler/lock";
  import { useQueryClient } from "@tanstack/svelte-query";
  import type { NewInitial } from "./trustprompt";
  import { ClonePanel } from "../clone";
  import ActionIcon from "../../shared/ui/ActionIcon.svelte";
  import FolderIcon from "../../shared/ui/FolderIcon.svelte";
  import { iconKind } from "../../shared/ui/foldericon";
  import type { StartArgs } from "../instances";
  import type { HostInfo } from "../hosts";
  import { createNewDialogModel } from "./model.svelte";

  let {
    host,
    hosts = [],
    onhost,
    onclose,
    onstart,
    busyReason,
    initial,
    canChooseUser = true,
    canSignInGitHub = true,
  }: {
    host: string;
    /** The nodes to choose from. With more than one, the dialog starts with a node field. */
    hosts?: HostInfo[];
    /** The user chose another node: the page starts the dialog again for that node. */
    onhost?: (id: string) => void;
    /** False hides Run as: the hub only lets an admin start an instance as another user. */
    canChooseUser?: boolean;
    /** False hides the GitHub sign-in: the hub only lets an admin start it. */
    canSignInGitHub?: boolean;
    onclose: () => void;
    onstart: (a: StartArgs) => void;
    busyReason?: string;
    initial?: NewInitial;
  } = $props();

  // The model holds the state and the rules. This file draws it. App remounts the dialog (#key) when the host changes;
  // a new `initial` (a 428 while the dialog is open) reaches the model without a remount.
  const model = createNewDialogModel({
    host: untrack(() => host),
    client: useQueryClient(),
    initial: () => initial,
    busyReason: () => busyReason,
    canChooseUser: () => canChooseUser,
    onstart: (args) => onstart(args),
  });

  // Escape and a click outside ask to close. A clone in progress keeps the dialog open, like the disabled Close button.
  function openChange(open: boolean) {
    if (!open && !model.cloneBusy) onclose();
  }
</script>

<Dialog.Root open={true} onOpenChange={openChange}>
  <Dialog.Content
    showCloseButton={false}
    class="flex h-dvh max-w-full flex-col gap-0 overflow-hidden rounded-none bg-background p-4 sm:h-auto sm:max-h-[80vh] sm:max-w-[560px] sm:rounded-xl"
  >
    <div class="flex items-center justify-between">
      <Dialog.Title class="font-heading text-lg">New instance</Dialog.Title>
      <Button variant="outline" size="touch" onclick={onclose} disabled={model.cloneBusy}>Close</Button>
    </div>
    <Dialog.Description class="sr-only">Choose a folder, then start an instance in it.</Dialog.Description>
    {#if hosts.length > 1}
      <div class="my-1 flex items-center gap-2">
        <Label id="node-label">Node</Label>
        <Select.Root
          type="single"
          value={host}
          disabled={model.cloning}
          onValueChange={(next) => next !== host && onhost?.(next)}
        >
          <Select.Trigger class="w-56 data-[size=default]:h-11" aria-label="Node">
            {hosts.find((entry) => entry.id === host)?.name ?? host}
          </Select.Trigger>
          <Select.Content>
            {#each hosts as h (h.id)}<Select.Item value={h.id} label={h.name} disabled={h.status !== "ok"}>
                {h.name}
              </Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
    {/if}
    {#if busyReason}
      <Alert.Root class="my-2 border-l-[3px] border-l-warning">
        <Alert.Description>
          This machine {busyReason}. A session or a clone that you start now can be cut off, and the page can show an
          error for something that worked.
        </Alert.Description>
        <div class="flex items-center gap-2">
          <Checkbox id="start-anyway" bind:checked={model.ack} />
          <Label for="start-anyway" class="min-h-11">Start anyway</Label>
        </div>
      </Alert.Root>
    {/if}
    {#if model.usersInfo}
      <div class="my-1 flex items-center gap-2">
        <Label id="runas-label">Run as</Label>
        <Select.Root
          type="single"
          value={model.user}
          disabled={model.cloning}
          onValueChange={(next) => model.changeUser(next)}
        >
          <Select.Trigger class="w-48 data-[size=default]:h-11" aria-labelledby="runas-label">
            {model.user}
          </Select.Trigger>
          <Select.Content>
            {#each model.usersInfo.users as u (u.name)}<Select.Item value={u.name} label={u.name}>
                {u.name}
              </Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
    {/if}
    <Breadcrumb.Root aria-label="Folder" class="my-1">
      <Breadcrumb.List class="gap-0">
        {#each [{ path: undefined, label: "Roots" }, ...model.crumbs] as c, i (c.path ?? "")}
          {#if i > 0}<Breadcrumb.Separator />{/if}
          <Breadcrumb.Item>
            {#if i === model.crumbs.length}
              <Breadcrumb.Page class="inline-flex min-h-11 items-center px-1.5">{c.label}</Breadcrumb.Page>
            {:else}
              <Breadcrumb.Link>
                {#snippet child({ props })}
                  <!-- eslint-disable-next-line svelte/no-restricted-html-elements -- the child snippet of a bits-ui component renders its own element (documented bits-ui pattern) -->
                  <button
                    {...props as Record<string, unknown>}
                    type="button"
                    class="inline-flex min-h-11 items-center px-1.5 hover:underline disabled:pointer-events-none disabled:opacity-50"
                    disabled={model.cloning}
                    onclick={() => model.go(c.path)}
                  >
                    {c.label}
                  </button>
                {/snippet}
              </Breadcrumb.Link>
            {/if}
          </Breadcrumb.Item>
        {/each}
      </Breadcrumb.List>
    </Breadcrumb.Root>
    <div class="mb-2 flex gap-2">
      <Button
        variant="outline"
        size="icon-touch"
        aria-label="Up one folder"
        title="Up one folder"
        disabled={!model.listing || model.listing.parent === null || model.cloning}
        onclick={() => model.go(model.listing!.parent!)}
      >
        <ActionIcon name="up" />
      </Button>
      <Button
        variant="outline"
        size="icon-touch"
        aria-label="New folder"
        title="New folder"
        aria-pressed={model.creating}
        disabled={model.atTop}
        onclick={() => (model.creating = !model.creating)}
      >
        <ActionIcon name="new-folder" />
      </Button>
      {#if model.canClone}<Button
          size="touch"
          disabled={model.atTop || model.cloning || model.needsAck}
          onclick={() => model.openClone()}
        >
          <ActionIcon name="github" />Clone with GitHub
        </Button>{/if}
    </div>
    {#if model.creating}
      <form
        class="mb-2 flex gap-2"
        onsubmit={(event) => {
          event.preventDefault();
          model.createFolder();
        }}
      >
        <Input class="h-11" placeholder="Folder name" aria-label="Folder name" bind:value={model.folderName} />
        <Button
          size="icon-touch"
          type="submit"
          aria-label="Create folder"
          title="Create folder"
          disabled={model.mkdirPending}
        >
          <ActionIcon name="new-folder" />
        </Button>
      </form>
    {/if}
    {#if model.cloning && model.listing}
      <ClonePanel
        {host}
        parent={model.listing.path}
        user={model.chosenUser}
        oncloned={(path) => model.cloned(path)}
        onclose={() => model.closeClone()}
        onbusy={(busy) => model.setCloneBusy(busy)}
        canSignIn={canSignInGitHub}
      />
    {:else}
      <div class="mb-2 min-h-0 flex-1 overflow-auto rounded-lg border bg-card">
        {#if model.listing && model.listing.dirs.length === 0}
          <Empty.Root class="border-0 p-4">
            <Empty.Header>
              <Empty.Title class="font-sans font-normal text-muted-foreground">No subfolders</Empty.Title>
            </Empty.Header>
          </Empty.Root>
        {:else}
          <Item.Group class="gap-0 divide-y">
            {#each model.listing?.dirs ?? [] as d (d.path)}
              <Item.Root
                size="xs"
                class="min-h-11 rounded-none border-0 hover:bg-muted {d.trusted === false
                  ? 'text-muted-foreground'
                  : ''}"
              >
                {#snippet child({ props })}
                  <!-- eslint-disable-next-line svelte/no-restricted-html-elements -- the child snippet of a bits-ui component renders its own element (documented bits-ui pattern) -->
                  <button
                    {...props}
                    type="button"
                    class="{props.class} cursor-pointer text-left"
                    onclick={() => model.go(d.path)}
                  >
                    <Item.Media><FolderIcon kind={iconKind(d)} /></Item.Media>
                    <Item.Content>
                      <Item.Title class="line-clamp-none [overflow-wrap:anywhere]">{d.name}</Item.Title>
                    </Item.Content>
                    {#if d.trusted === false}<span class="inline-flex flex-none" role="img" aria-label="not trusted">
                        <Lock width={18} height={18} aria-hidden="true" />
                      </span>{/if}
                  </button>
                {/snippet}
              </Item.Root>
            {/each}
          </Item.Group>
        {/if}
      </div>
      <div class="grid gap-2">
        <Input class="h-11" placeholder="Name (optional)" aria-label="Name" bind:value={model.name} />
        {#if model.error}<Alert.Root variant="destructive">
            <Alert.Description>{model.error}</Alert.Description>
          </Alert.Root>{/if}
        {#if model.trustPrompt}
          <Alert.Root>
            <Alert.Description class="[overflow-wrap:anywhere]">
              Claude Code does not yet trust <code>{model.trustPrompt.path}</code>
              {#if model.trustPrompt.user}
                for <code>{model.trustPrompt.user}</code>
              {/if}
              on this node. Files in a trusted folder can run code without asking.
            </Alert.Description>
            <div class="flex gap-2 pt-1">
              <Button size="touch" disabled={model.needsAck} onclick={() => model.start(true)}>Trust and start</Button>
              {#if model.canCancelTrust}
                <Button variant="outline" size="touch" onclick={() => model.cancelTrust()}>Cancel</Button>
              {/if}
            </div>
          </Alert.Root>
        {/if}
        {#if model.canStartPlain}
          <Button size="touch" disabled={model.atTop || model.needsAck} onclick={() => model.start()}>
            Start here
          </Button>
        {/if}
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
