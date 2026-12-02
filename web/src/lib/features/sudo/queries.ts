import type { QueryClient } from "@tanstack/svelte-query";
import { denySudoRequest, listSudoRequests } from "./api";

export const SUDO_KEY = ["sudo", "requests"] as const;
export const SUDO_POLL_MS = 5000;

export const sudoRequestsQuery = () => ({
  queryKey: SUDO_KEY,
  queryFn: listSudoRequests,
  staleTime: 2000,
  refetchOnWindowFocus: true,
  retry: false as const,
});

export const denySudoMutation = (client: QueryClient) => ({
  mutationKey: [...SUDO_KEY, "deny"] as const,
  mutationFn: (id: string) => denySudoRequest(id),
  onSettled: () => client.invalidateQueries({ queryKey: SUDO_KEY }),
});
