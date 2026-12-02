<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { createMutation, createQueries, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { hostsQuery } from "../hosts";
  import { instancesQuery } from "../instances/queries";
  import { denySudoMutation, SUDO_POLL_MS, sudoRequestsQuery } from "./queries";

  // The sudo requests that wait for the owner. An admin sees them. The card shows only while the list is not empty,
  // and the list refetches every 5 seconds then. Open goes to the authentik page, where the owner reads the command
  // and signs. This page never shows the link or the command. The node and instance names come from the hosts and
  // instances queries of the page, and a row falls back to the id when the name is not known.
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
  const list = $derived(Array.isArray(requests.data) ? requests.data : []);
  const nodeIds = $derived([...new Set(list.map((item) => item.nodeId))]);
  const instances = createQueries(() => ({ queries: nodeIds.map((nodeId) => instancesQuery(nodeId)) }));

  // The time left shows in whole minutes and moves with a clock of its own.
  let now = $state(Date.now());
  $effect(() => {
    if (list.length === 0) return;
    const timer = setInterval(() => (now = Date.now()), 10_000);
    return () => clearInterval(timer);
  });

  const nodeName = (id: string) => hosts.data?.find((host) => host.id === id)?.name || id;
  const instanceName = (nodeId: string, id: string) =>
    instances[nodeIds.indexOf(nodeId)]?.data?.find((item) => item.id === id)?.name || id;
  function timeLeft(expiresAt: number): string {
    const minutes = Math.floor((expiresAt - now) / 60_000);
    if (expiresAt <= now) return "Expired";
    return minutes < 1 ? "Less than 1 min left" : `${minutes} min left`;
  }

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
          <li data-sudo={item.id} class="grid min-w-0 gap-2 rounded-lg border bg-card p-3">
            <div class="grid min-w-0 gap-0.5 text-sm">
              <span class="font-medium [overflow-wrap:anywhere]">
                {nodeName(item.nodeId)} · {instanceName(item.nodeId, item.instanceId)}
              </span>
              {#if item.reason}<span class="text-muted-foreground [overflow-wrap:anywhere]">{item.reason}</span>{/if}
              <span class="text-muted-foreground">{timeLeft(item.expiresAt)}</span>
            </div>
            <div class="flex flex-wrap gap-2">
              <Button size="touch" externalHref={item.link} target="_blank" rel="noopener noreferrer">Open</Button>
              <Button variant="outline" size="touch" disabled={deny.isPending} onclick={() => refuse(item.id)}>
                Deny
              </Button>
            </div>
          </li>
        {/each}
      </ul>
    </Card.Content>
  </Card.Root>
{/if}
