import { createQuery } from "@tanstack/svelte-query";
import { grantsQuery, statusQuery } from "#lib/features/ssh";
import { SUDO_BADGE_POLL_MS, sudoRequestsQuery } from "#lib/features/sudo";

// The badge on Access requests counts the SSH and sudo requests that wait for the owner. The navigation is on every page, so the reads are
// light: the status is read once in a while, and the grants only for an admin when SSH is set up. The sudo requests need
// no SSH setup. TanStack stops the
// 15 second timers in a hidden tab. Both navs call this with the same query keys, so TanStack shares the queries and the
// poll runs once. Call it during component init.
const SSH_STATUS_STALE_MS = 300_000;
const SSH_BADGE_POLL_MS = 15_000;

export function pendingGrants(isAdmin: () => boolean): { readonly count: number } {
  const status = createQuery(() => ({
    ...statusQuery(),
    staleTime: SSH_STATUS_STALE_MS,
    refetchOnWindowFocus: false,
    enabled: isAdmin(),
  }));
  const grants = createQuery(() => ({
    ...grantsQuery(),
    refetchInterval: SSH_BADGE_POLL_MS,
    enabled: isAdmin() && status.data?.setUp === true,
  }));
  const sudo = createQuery(() => ({
    ...sudoRequestsQuery(),
    refetchInterval: SUDO_BADGE_POLL_MS,
    enabled: isAdmin(),
  }));
  const count = $derived(
    (grants.data?.filter((grant) => grant.state === "pending").length ?? 0) +
      (Array.isArray(sudo.data) ? sudo.data.length : 0),
  );
  return {
    get count() {
      return count;
    },
  };
}
