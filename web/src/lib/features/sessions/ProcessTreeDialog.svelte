<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { SvelteSet } from "svelte/reactivity";
  import { connectProcessTree } from "../../realtime/processtree";
  import { formatMemory } from "../../shared/memory";
  import type { TreeUpdate } from "./api";
  import { processForest, treeStatusText } from "./processorder";
  import ProcessTree from "./ProcessTree.svelte";

  type Props = { host: string; instance: string; session: string; open?: boolean };
  let { host, instance, session, open = $bindable(false) }: Props = $props();

  const id = $derived(JSON.stringify([host, instance, session]));
  // The last update with the session it belongs to, so that the tree of another session never shows.
  let received = $state.raw<{ id: string; update: TreeUpdate }>();
  const opened = new SvelteSet<number>();
  const update = $derived<TreeUpdate>(received?.id === id ? received.update : { status: "loading" });
  const forest = $derived(update.status === "ok" ? processForest(update.processes ?? []) : []);
  // The first root is the session process. It is the total line, and the tree starts with its children.
  const root = $derived(forest[0]);
  const items = $derived(root ? [...root.children, ...forest.slice(1)] : []);

  // The size that the tree keeps after a branch closes, so that the scroll position does not move.
  let content = $state<HTMLElement>();
  let held = $state.raw<{ width: string; height: string }>();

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
      held = undefined;
      opened.clear();
    };
  });

  function hold() {
    const scroller = content?.parentElement;
    if (!scroller) return;

    held = {
      width: `${scroller.scrollLeft + scroller.clientWidth}px`,
      height: `${scroller.scrollTop + scroller.clientHeight}px`,
    };
  }

  function setOpen(pid: number, next: boolean) {
    if (next) {
      opened.add(pid);
      return;
    }

    hold();
    opened.delete(pid);
  }
</script>

<Dialog.Root bind:open>
  <!-- The dialog hangs from the top and is not centered: a centered dialog moves its rows each time its height changes. -->
  <Dialog.Content class="top-[7dvh] flex max-h-[85dvh] translate-y-0 flex-col gap-3 sm:max-w-2xl">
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
        <div
          bind:this={content}
          class="w-max min-w-full"
          style:min-width={held?.width}
          style:min-height={held?.height}
          data-tree-content
        >
          <div class="sticky top-0 z-10 bg-popover pb-1">
            <div class="flex gap-2 text-xs text-muted-foreground">
              <span class="flex-1">Process</span>
              <div class="sticky right-0 flex flex-none gap-2 bg-popover pl-2">
                <span class="w-16 text-right">Own</span>
                <span class="w-16 text-right">Total</span>
              </div>
            </div>
            {#if root}
              <div class="flex gap-2 border-b py-2 font-semibold whitespace-nowrap" data-total-line>
                <span class="flex-1">Total ({root.name})</span>
                <div class="sticky right-0 flex flex-none gap-2 bg-popover pl-2">
                  <span class="w-16 text-right tabular-nums">{formatMemory(root.bytes)}</span>
                  <span class="w-16 text-right tabular-nums">{formatMemory(root.total)}</span>
                </div>
              </div>
            {/if}
          </div>
          <ProcessTree {items} {opened} onopen={setOpen} />
        </div>
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
