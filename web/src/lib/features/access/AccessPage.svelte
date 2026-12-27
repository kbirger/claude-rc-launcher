<script lang="ts">
  import RowsSkeleton from "#lib/components/RowsSkeleton.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { appShell } from "../../shared/appshell";
  import { ApproveSheet, GrantList, grantsQuery, statusQuery, unlockWays, type Grant } from "../ssh";
  import { SudoRequestList, sudoRequestsQuery, type SudoResult } from "../sudo";
  import { devicesQuery, PendingChanges, pendingChangeIds } from "../sudo/devices";
  import { pendingGrant, sudoLinkPending, type SudoLink } from "./link";
  import { PhoneApprover } from "./phoneapprove.svelte";

  // The requests that wait for the owner: sudo (admin only) and SSH, with the active SSH grants. A sudo request needs no
  // SSH setup. The approval sheet is outside the status branches, so that a failed refetch cannot unmount it.
  let {
    canAdmin,
    sudoResult,
    ondismisssudo,
    grantId,
    ongrantread,
    sudoLink,
    onsudolinkread,
  }: {
    canAdmin: boolean;
    /** The result of a sudo approval, after the hub's callback sent the browser back here. */
    sudoResult?: SudoResult | undefined;
    ondismisssudo?: () => void;
    /** The grant of the `?grant=` link of a notification: its approval opens when it is pending. */
    grantId?: string | undefined;
    /** Called once the link was read, so that the page can drop it from the address. */
    ongrantread?: () => void;
    /** The sudo request or device change of a notification that the app opened: the phone approves it at once. */
    sudoLink?: SudoLink | undefined;
    /** Called once the sudo link was read. */
    onsudolinkread?: () => void;
  } = $props();

  const status = createQuery(() => statusQuery());
  const grants = createQuery(() => ({ ...grantsQuery(), enabled: grantId !== undefined }));
  // The grant as it was when the owner opened its approval.
  let approving = $state.raw<Grant | null>(null);
  // Inside the app shell, a phone that has joined the vault approves with its own key.
  const phone = new PhoneApprover(appShell(), useQueryClient());
  // The web view of the app has no passkeys. So on a phone that is not set up, the sheet works with a passphrase only.
  const sheetWorks = $derived(!phone.needsSetup || (status.data !== undefined && unlockWays(status.data).passphrase));

  $effect(() => {
    void phone.load();
  });

  // The link that was read already: a link opens its approval once.
  let linkRead: string | undefined;

  // A tap on a notification opens the approval of its request once the list has it: on the phone's own prompt when it
  // can approve, else in the sheet. A request that is no longer pending opens nothing: the list shows how it ended. A
  // phone that is not set up and has no other way opens nothing too: the page says what to do.
  // The link to act on now: once the list, the setup and the phone's state are known, and only once per link.
  const linkToRead = (): { id: string; list: Grant[] } | undefined => {
    const ready = grants.data && status.data?.setUp && phone.loaded;
    return ready && grantId !== undefined && grantId !== linkRead ? { id: grantId, list: grants.data! } : undefined;
  };

  $effect(() => {
    const link = linkToRead();
    if (!link) return;
    linkRead = link.id;
    const pending = pendingGrant(link.list, link.id);
    if (pending && phone.ready) untrack(() => void phone.approve(pending.id));
    else if (sheetWorks) approving = pending ?? approving;
    ongrantread?.();
  });

  // The sudo request or device change of a notification's Approve in the app: the phone's own prompt when it is a sudo
  // device, else authentik's page in a Chrome tab. Once the phone's state and the pending list are known, once per link.
  const linkedSudo = createQuery(() => ({ ...sudoRequestsQuery(), enabled: canAdmin && sudoLink?.kind === "sudo" }));
  const linkedChanges = createQuery(() => ({
    ...devicesQuery(),
    enabled: canAdmin && sudoLink?.kind === "device-change",
  }));
  let sudoLinkRead: string | undefined;

  const pendingIds = (link: SudoLink): string[] | undefined =>
    link.kind === "sudo" ? linkedSudo.data?.map((item) => item.id) : pendingChangeIds(linkedChanges.data);

  $effect(() => {
    const link = sudoLink;
    if (!link || link.id === sudoLinkRead || !phone.loaded) return;
    const pending = sudoLinkPending(link, pendingIds(link));
    if (pending === undefined) return;
    sudoLinkRead = link.id;
    if (pending) untrack(() => void (phone.sudoReady ? phone.approve(link.id, link.kind) : phone.openStep(link.id)));
    onsudolinkread?.();
  });
</script>

<h2 class="font-heading mb-3 text-lg font-bold">Access requests</h2>
{#if sudoResult}
  <Alert.Root class="mb-3" variant={sudoResult.ok ? "default" : "destructive"} role="status">
    <Alert.Description class="flex flex-wrap items-center justify-between gap-3">
      <span>{sudoResult.text}</span>
      {#if ondismisssudo}
        <Button variant="outline" size="touch" onclick={ondismisssudo}>Dismiss</Button>
      {/if}
    </Alert.Description>
  </Alert.Root>
{/if}
{#if phone.problem}
  <Alert.Root class="mb-3" variant="destructive" role="alert">
    <Alert.Description>{phone.problem}</Alert.Description>
  </Alert.Root>
{/if}
{#if canAdmin}
  <SudoRequestList
    onapprovephone={phone.sudoReady ? (id) => void phone.approve(id, "sudo") : undefined}
    onopenstep={phone.inShell ? (id) => void phone.openStep(id) : undefined}
    phonebusy={phone.busy}
  />
  <PendingChanges
    onapprovephone={phone.sudoReady ? (id) => void phone.approve(id, "device-change") : undefined}
    onopenstep={phone.inShell ? (id) => void phone.openStep(id) : undefined}
    ownKid={phone.kid}
    phonebusy={phone.busy}
  />
{/if}
{#if status.error}
  <Alert.Root variant="destructive">
    <Alert.Description>Could not load SSH access: {status.error.message}</Alert.Description>
  </Alert.Root>
{/if}
{#if status.isPending}
  <RowsSkeleton label="Loading requests..." />
{:else if status.data?.setUp}
  <h3 class="font-heading mb-2 font-bold">SSH requests</h3>
  {#if phone.needsSetup}
    <Alert.Root class="mb-3" role="status" data-phone-setup>
      <Alert.Title>This phone cannot approve SSH requests yet</Alert.Title>
      <Alert.Description>
        It is not set up, or it lost its key, for example after a new install of the app. Set it up again, or approve
        the request in a browser.
      </Alert.Description>
      <div class="mt-2">
        <Button size="touch" href={resolve("/settings/phone-app")}>Set up this phone</Button>
      </div>
    </Alert.Root>
  {/if}
  <GrantList
    onapprove={sheetWorks ? (grant) => (approving = grant) : undefined}
    onapprovephone={phone.ready ? (grant) => void phone.approve(grant.id) : undefined}
    phonebusy={phone.busy}
  />
{:else if status.data}
  <p class="text-sm text-muted-foreground">SSH access is not set up.</p>
  <Button variant="outline" size="touch" class="mt-2" href={resolve("/settings/ssh")}>Set up SSH access</Button>
{/if}
{#if approving && status.data?.setUp}
  {#key approving.id}
    <ApproveSheet grant={approving} status={status.data} onclose={() => (approving = null)} />
  {/key}
{/if}
