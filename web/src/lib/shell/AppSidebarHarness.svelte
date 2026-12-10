<script lang="ts">
  // Test helper: the sidebar reads the shell from its context and must sit in a Sidebar.Provider.
  import type { Role } from "#lib/features/auth";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import { createQueryClient } from "#lib/shared/query";
  import { QueryClientProvider, type QueryClient } from "@tanstack/svelte-query";
  import { setShell } from "./context";
  import AppSidebar from "./AppSidebar.svelte";

  let {
    role,
    client = createQueryClient(),
    noLogin = false,
  }: { role: Role; client?: QueryClient; noLogin?: boolean } = $props();
  // The role of a test does not change while the harness is mounted.
  // svelte-ignore state_referenced_locally
  const mine = role;
  // svelte-ignore state_referenced_locally
  const logoutUrl = noLogin ? undefined : "/auth/logout";
  setShell({
    user: "Ada Owner",
    email: undefined,
    role: mine,
    logoutUrl,
    can: (need: Role) => ({ read: 1, write: 2, admin: 3 })[mine] >= { read: 1, write: 2, admin: 3 }[need],
  } as never);
</script>

<QueryClientProvider {client}>
  <Sidebar.Provider>
    <AppSidebar />
  </Sidebar.Provider>
</QueryClientProvider>
