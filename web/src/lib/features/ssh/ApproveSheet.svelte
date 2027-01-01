<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import UsernameHint from "./UsernameHint.svelte";
  import { inAppShell } from "../../shared/appshell";
  import { PASSPHRASE_NAME } from "./passphrase";
  import { PASSKEY_USE_IN_APP } from "./prf";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import ResponsiveSheetContent from "#lib/components/ResponsiveSheetContent.svelte";
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { CONNECT_TEXT, type Grant, type Maintenance, type SshStatus } from "./api";
  import { createApproveModel, listText as list, maintenanceHeadline as headline } from "./approve.svelte";
  import { unlockWays } from "./unlock";

  // The owner reads one request and approves it. The approve model holds the state. Mount it fresh for each grant: it
  // reads `grant` once. The node cannot prove which instance asked, so the instance is only "claimed by the session".
  let {
    grant,
    status,
    onclose,
  }: {
    grant: Grant;
    /** The last status that loaded. A failed refetch keeps it. */
    status: SshStatus;
    onclose: () => void;
  } = $props();

  const model = createApproveModel({
    client: useQueryClient(),
    grant: untrack(() => grant),
    status: () => status,
    onclose: () => onclose(),
  });
  const uid = $props.id();
  const ways = $derived(unlockWays(status));
  // With a passkey and a passphrase, the passkey comes first and a link opens the passphrase field.
  let typing = $state(false);
  const wrap = "min-w-0 [overflow-wrap:anywhere]";
  const WARNING = "This gives the full power of the account on the target. The target cannot limit it to read-only.";
  const MAINTENANCE_WARNING =
    "It uses the provisioner key, not the key of a session. The change runs as soon as you approve.";
  const ACTIONS: Record<Maintenance["action"], string> = {
    sources: "Change the nodes",
    uninstall: "Retire: remove the key lines",
    install: "Put the key line back",
  };
  const ROUTER_NO_LIMIT = "The router does not limit this key by address. Your approval is the control.";
  const ROUTER_SAME_LINE = "The key line on the router stays the same. Only the list of the router script changes.";
  // The sheet focuses its title, not the minutes field: a focused field opens the keyboard on a phone, and the
  // keyboard hides the Approve button.
  let title = $state<HTMLElement | null>(null);
  const focusTitle = (event: Event) => {
    event.preventDefault();
    title?.focus({ preventScroll: true });
  };
  const work = model.work;
  const target = $derived(model.target);
  const router = $derived(model.router);
</script>

<Sheet.Root
  open={true}
  onOpenChange={(value) => {
    if (!value && !model.busy) onclose();
  }}
>
  <ResponsiveSheetContent onOpenAutoFocus={focusTitle}>
    <Sheet.Header>
      <Sheet.Title bind:ref={title} tabindex={-1} class="outline-none">
        {work ? "Approve SSH maintenance" : "Approve SSH access"}
      </Sheet.Title>
      <Sheet.Description class="sr-only">Check the request, unlock, and approve it.</Sheet.Description>
    </Sheet.Header>
    <div class="grid min-w-0 gap-3 px-4">
      <dl class="grid min-w-0 gap-1.5 text-sm">
        {#if work}
          <div class="flex min-w-0 justify-between gap-3">
            <dt class="text-muted-foreground">Action</dt>
            <dd class="{wrap} font-semibold">{ACTIONS[work.action]}</dd>
          </div>
        {:else}
          <div class="flex min-w-0 justify-between gap-3">
            <dt class="text-muted-foreground">Node</dt>
            <dd class={wrap}>{model.hostName(grant.nodeId)}</dd>
          </div>
          <div class="flex min-w-0 justify-between gap-3">
            <dt class="text-muted-foreground">Instance</dt>
            <dd class={wrap}>{grant.instanceId} (claimed by the session)</dd>
          </div>
        {/if}
        <div class="flex min-w-0 justify-between gap-3">
          <dt class="text-muted-foreground">Target</dt>
          <dd class={wrap}>
            {grant.targetId}{#if target}
              <span class="block font-mono text-xs">{target.account}@{target.address}:{target.port}</span>
            {/if}
          </dd>
        </div>
        {#if !work}
          <div class="flex min-w-0 justify-between gap-3">
            <dt class="text-muted-foreground">Requested</dt>
            <dd>{grant.minutes} minutes</dd>
          </div>
        {/if}
        {#if grant.reason}
          <div class="flex min-w-0 justify-between gap-3">
            <dt class="text-muted-foreground">Reason</dt>
            <dd class={wrap}>{grant.reason}</dd>
          </div>
        {/if}
      </dl>
      {#if grant.trigger === "connect"}
        <p class="text-sm">{CONNECT_TEXT}</p>
      {/if}
      {#if work}
        <Alert.Root role="note" variant="destructive">
          <Alert.Description class="{wrap} grid gap-1">
            <span class="font-semibold">{headline(work, grant.targetId, router)}</span>
            {#if router}
              {#if work.action === "sources"}
                <span data-router-text>{ROUTER_SAME_LINE}</span>
                <span class="text-xs">
                  Nodes now: {model.nodeNames(work.fromNodes)}. Nodes after: {model.nodeNames(work.toNodes ?? [])}.
                </span>
              {:else}
                <span class="text-xs">Nodes: {model.nodeNames(work.fromNodes)}</span>
              {/if}
              <span data-router-text>{ROUTER_NO_LIMIT}</span>
            {:else if work.action === "sources"}
              {#if model.sameAddresses}
                <span>The list of addresses does not change: {list(work.fromSources)}</span>
              {:else}
                <span>SSH will be allowed only from: {list(work.toSources ?? [])}</span>
                <span>from: {list(work.fromSources)}</span>
              {/if}
              <span class="text-xs">
                Nodes now: {model.nodeNames(work.fromNodes)}. Nodes after: {model.nodeNames(work.toNodes ?? [])}.
              </span>
            {:else if work.action === "install"}
              <span>SSH will be allowed only from: {list(work.fromSources)}</span>
              <span class="text-xs">Nodes: {model.nodeNames(work.fromNodes)}</span>
            {:else}
              <span>The addresses now allowed: {list(work.fromSources)}</span>
              <span class="text-xs">Nodes: {model.nodeNames(work.fromNodes)}</span>
            {/if}
            <span>{MAINTENANCE_WARNING}</span>
          </Alert.Description>
        </Alert.Root>
      {:else}
        <Alert.Root role="note" variant="destructive">
          <Alert.Description class={wrap}>{WARNING}</Alert.Description>
        </Alert.Root>
      {/if}
      {#if !work}
        <div class="grid gap-1">
          <Label for="{uid}-minutes">Minutes (1 to 480)</Label>
          <Input
            id="{uid}-minutes"
            type="number"
            inputmode="numeric"
            min="1"
            max="480"
            step="1"
            class="h-11"
            disabled={model.busy}
            bind:value={model.minutes}
          />
        </div>
      {/if}
      {#if model.finished}
        <!-- The run is over: nothing to unlock. -->
      {:else if ways.passkey && !typing}
        <p class="text-sm text-muted-foreground">The passkey asks you to confirm.</p>
        {#if ways.passphrase}
          <div>
            <Button
              type="button"
              variant="link"
              class="h-11 px-0"
              disabled={model.busy}
              onclick={() => (typing = true)}
            >
              Use the passphrase
            </Button>
          </div>
        {/if}
      {:else if !ways.passphrase && inAppShell()}
        <p class="text-sm text-muted-foreground">{PASSKEY_USE_IN_APP}</p>
      {:else}
        <div class="grid gap-1">
          <Label for="{uid}-pass">Passphrase</Label>
          <UsernameHint />
          <Input
            id="{uid}-pass"
            name={PASSPHRASE_NAME}
            type="password"
            class="h-11"
            autocomplete="current-password"
            autocapitalize="off"
            spellcheck={false}
            disabled={model.busy}
            bind:value={model.passphrase}
          />
        </div>
      {/if}
      {#if model.notice}
        <Alert.Root role="status">
          <Alert.Description class={wrap}>{model.notice}</Alert.Description>
        </Alert.Root>
      {/if}
      {#if model.problem}
        <Alert.Root variant="destructive" role="alert">
          <Alert.Description class={wrap}>{model.problem}</Alert.Description>
        </Alert.Root>
      {/if}
    </div>
    <Sheet.Footer class="px-4">
      {#if !model.finished}
        <Button type="button" size="touch" disabled={model.busy} onclick={() => model.submit()}>
          {model.busy ? "Approving..." : "Approve"}
        </Button>
      {/if}
      <Button type="button" variant="outline" size="touch" disabled={model.busy} onclick={onclose}>
        {model.finished ? "Close" : "Cancel"}
      </Button>
    </Sheet.Footer>
  </ResponsiveSheetContent>
</Sheet.Root>
