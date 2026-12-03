<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import type { ReleaseNote } from "./api";
  import NotesList from "./NotesList.svelte";
  import { releasePageUrl } from "./releasenotes";
  import type { Gate } from "./updategate";

  // The steps of one flagged update, with the tick that allows it. The parent remounts it when the notes or the target
  // change, so a tick never counts for text that the user did not see.
  let {
    title,
    action,
    gate,
    releases,
    to,
    hub,
    onconfirm,
    onclose,
  }: {
    title: string;
    action: string;
    gate: Gate;
    releases: ReleaseNote[];
    to: string;
    /** The hub and the nodes have their own manual steps. */
    hub: boolean;
    /** Absent when the user cannot run updates. */ onconfirm?: () => void;
    onclose: () => void;
  } = $props();

  let ticked = $state(false);
  let atEnd = $state(false);

  // Only the step sections for this machine, not the whole notes of each release.
  const steps = $derived(
    releases.flatMap((release) => {
      const body = [
        release.breakingSteps && `**Breaking changes**\n\n${release.breakingSteps}`,
        release.manualSteps && `**Manual update**\n\n${release.manualSteps}`,
        hub
          ? release.manualHubSteps && `**Manual update (hub)**\n\n${release.manualHubSteps}`
          : release.manualNodeSteps && `**Manual update (node)**\n\n${release.manualNodeSteps}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return body ? [{ ...release, body }] : [];
    }),
  );

  // The tick waits until the end of long steps was on the screen. The text renders late, so a change measures again.
  function measure(node: HTMLElement) {
    const check = () =>
      (atEnd = !node.querySelector("[data-unrendered]") && node.scrollHeight - node.scrollTop - node.clientHeight <= 4);
    const observer = new MutationObserver(check);
    observer.observe(node, { childList: true, subtree: true });
    // A rotation or a resize changes what fits, with no scroll event.
    const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    sizes?.observe(node);
    node.addEventListener("scroll", check);
    window.addEventListener("resize", check);
    check();

    return () => {
      observer.disconnect();
      sizes?.disconnect();
      node.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
    };
  }
</script>

<Dialog.Root open onOpenChange={(open) => !open && onclose()}>
  <Dialog.Content class="flex max-h-[85dvh] flex-col sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>
        {#if gate === "locked"}
          This update needs manual steps. Do them on that machine.
        {:else if gate === "unknown"}
          The release notes are not available. Read them on the release page before you update.
        {:else}
          This update has breaking changes.
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    {#if steps.length}
      <div data-steps class="grid min-h-0 gap-3 overflow-y-auto rounded-lg border p-3" {@attach measure}>
        <NotesList releases={steps} />
      </div>
    {/if}

    <a
      class="w-fit text-primary underline-offset-4 hover:underline"
      href={releasePageUrl(to)}
      target="_blank"
      rel="noreferrer external"
    >
      Full release notes
    </a>

    {#if onconfirm && gate !== "locked"}
      <div class="flex items-center gap-2">
        <Checkbox id="read-steps" disabled={steps.length > 0 && !atEnd && !ticked} bind:checked={ticked} />
        <Label for="read-steps">I read the steps</Label>
      </div>
      {#if steps.length && !atEnd && !ticked}
        <p class="text-xs text-muted-foreground">Scroll to the end of the steps to continue.</p>
      {/if}
    {/if}

    <Dialog.Footer>
      <Button variant="outline" onclick={onclose}>{onconfirm && gate !== "locked" ? "Cancel" : "Close"}</Button>
      {#if onconfirm && gate !== "locked"}
        <Button disabled={!ticked} onclick={onconfirm}>{action}</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
