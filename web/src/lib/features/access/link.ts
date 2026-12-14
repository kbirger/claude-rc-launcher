import type { Grant } from "../ssh";

/** The request of a `?grant=` link, when it still waits for an answer. A request that ended opens nothing. */
export function pendingGrant(grants: Grant[], grantId: string): Grant | undefined {
  const linked = grants.find((grant) => grant.id === grantId);
  return linked?.state === "pending" ? linked : undefined;
}
