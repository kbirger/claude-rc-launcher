<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { hostsQuery } from "../hosts";
  import { denySudoMutation, SUDO_POLL_MS, sudoRequestsQuery } from "./queries";
  import SudoRequestRow from "./SudoRequestRow.svelte";

  // The sudo requests that wait for the owner. An admin sees them. The card shows only while the list is not empty,
  // and the list refetches every 5 seconds then. Open goes to the authentik page, where the owner reads the command
  // and signs. This page never shows the link or the command. The node name comes from the hosts query, and each row
  // reads the instance name itself. A row falls back to the id when the name is not known. Inside the app shell, a
  // phone that is a sudo device approves with its own key (`onapprovephone`), and authentik's page opens in a Chrome tab
  // (`onopenstep`).
  let {
    onapprovephone,
    onopenstep,
    phonebusy = "",
  }: {
    onapprovephone?: (id: string) => void;
    onopenstep?: (id: string) => void;
    phonebusy?: string;
  } = $props();

  const client = useQueryClient();
  const requests = createQuery(() => {
    const base = sudoRequestsQuery();
    return {
      ...base,
      refetchInterval: (query: { state: { data?: unknown[] } }) => (query.state.data?.length ? SUDO_POLL_MS : false),
    };
  });
  const hosts = createQuery(() => hostsQuery());
  const deny = createMutation(() => denySudoMutation(client));
  // A device change has an entry in the same list, with no node. The Device change block shows it, not this card.
  const list = $derived(Array.isArray(requests.data) ? requests.data.filter((item) => item.nodeId !== "") : []);

  // The time left shows in whole minutes and moves with a clock of its own.
  let now = $state(Date.now());
  $effect(() => {
    if (list.length === 0) return undefined;
    const timer = setInterval(() => (now = Date.now()), 10_000);
    return () => clearInterval(timer);
  });

  const nodeName = (id: string) => hosts.data?.find((host) => host.id === id)?.name || id;

  let problem = $state("");

  async function refuse(id: string) {
    problem = "";

    try {
      await deny.mutateAsync(id);
    } catch (error) {
      problem = error instanceof Error ? error.message : "The change failed.";
    }
  }
</script>

{#if list.length > 0}
  <Card.Root class="mb-3" size="sm">
    <Card.Header>
      <Card.Title>Sudo requests</Card.Title>
      <Card.Description>
        A session asks to run one command as root. Open the page to read it and approve.
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-2">
      {#if problem}
        <Alert.Root variant="destructive" role="alert"><Alert.Description>{problem}</Alert.Description></Alert.Root>
      {/if}
      <ul class="grid min-w-0 gap-2">
        {#each list as item (item.id)}
          <SudoRequestRow
            {item}
            nodeName={nodeName(item.nodeId)}
            {now}
            denying={deny.isPending}
            ondeny={refuse}
            {onapprovephone}
            {onopenstep}
            {phonebusy}
          />
        {/each}
      </ul>
    </Card.Content>
  </Card.Root>
{/if}
