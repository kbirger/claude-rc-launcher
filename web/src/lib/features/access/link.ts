import type { Grant } from "../ssh";

/** The sudo request or device change of a tapped notification in the app (`?sudo-request=` or `?change=`). */
export type SudoLink = { kind: "sudo" | "device-change"; id: string };

/** The link of `?sudo-request=<id>` or `?change=<id>`, the first that is there. */
export function sudoLinkOf(params: Pick<URLSearchParams, "get">): SudoLink | undefined {
  const request = params.get("sudo-request");
  if (request) return { kind: "sudo", id: request };
  const change = params.get("change");
  return change ? { kind: "device-change", id: change } : undefined;
}

/**
 * Whether the request of [link] still waits: [ids] are the ids of the pending requests of its kind, or undefined while
 * they load. A request that ended opens nothing.
 */
export const sudoLinkPending = (link: SudoLink, ids: string[] | undefined): boolean | undefined =>
  ids === undefined ? undefined : ids.includes(link.id);

/** The request of a `?grant=` link, when it still waits for an answer. A request that ended opens nothing. */
export function pendingGrant(grants: Grant[], grantId: string): Grant | undefined {
  const linked = grants.find((grant) => grant.id === grantId);
  return linked?.state === "pending" ? linked : undefined;
}
