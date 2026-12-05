<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { SvelteSet } from "svelte/reactivity";
  import { connectProcessTree } from "../../realtime/processtree";
  import type { TreeUpdate } from "./api";
  import { processForest, treeStatusText } from "./processorder";
  import ProcessTree from "./ProcessTree.svelte";

  type Props = { host: string; instance: string; session: string; open?: boolean };
  let { host, instance, session, open = $bindable(false) }: Props = $props();

  const id = $derived(JSON.stringify([host, instance, session]));
  // The last update with the session it belongs to, so that the tree of another session never shows.
  let received = $state.raw<{ id: string; update: TreeUpdate }>();
  const closed = new SvelteSet<number>();
  const update = $derived<TreeUpdate>(received?.id === id ? received.update : { status: "loading" });
  const items = $derived(update.status === "ok" ? processForest(update.processes ?? []) : []);

  // The stream is open only while the dialog is. Its end drops the tree, so the next open starts empty.
  $effect(() => {
    if (!open) return undefined;
    const key = { host, instance, session };
    const from = id;
    let active = true;
    const stop = connectProcessTree(key, (next) => {
      if (active) received = { id: from, update: next };
    });

    return () => {
      active = false;
      stop();
      received = undefined;
      closed.clear();
    };
  });

  function setOpen(pid: number, next: boolean) {
    if (next) closed.delete(pid);
    else closed.add(pid);
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="flex max-h-[85dvh] flex-col gap-3 sm:max-w-2xl">
    <Dialog.Title class="font-heading text-lg">Memory</Dialog.Title>
    <Dialog.Description class="sr-only">The processes of this session and the memory they use.</Dialog.Description>
    {#if update.status === "loading"}
      <RowsSkeleton label={treeStatusText.loading} count={5} />
    {:else if update.status !== "ok"}
      <p role="status" class="text-muted-foreground">{treeStatusText[update.status]}</p>
    {:else}
      {#if update.truncated}
        <Alert.Root><Alert.Description>Only the largest processes are shown.</Alert.Description></Alert.Root>
      {/if}
      <!-- One scroller for the header and the tree, so that the columns stay together when a deep tree scrolls sideways. -->
      <div class="min-h-0 min-w-0 overflow-auto">
        <div class="w-max min-w-full">
          <div class="sticky top-0 z-10 flex gap-2 bg-popover pb-1 text-xs text-muted-foreground">
            <span class="flex-1">Process</span>
            <div class="sticky right-0 flex flex-none gap-2 bg-popover pl-2">
              <span class="w-16 text-right">Own</span>
              <span class="w-16 text-right">Total</span>
            </div>
          </div>
          <ProcessTree {items} {closed} onopen={setOpen} />
        </div>
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
