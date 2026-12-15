import { request } from "../../shared/http";

/**
 * A sudo request that waits for the owner (`GET /api/sudo/requests`, admin only). Times are unix milliseconds. `link`
 * is the authentik page that shows the command. It is for the Open button only: the page never prints it.
 */
export type SudoRequest = {
  id: string;
  nodeId: string;
  requestId: string;
  instanceId: string;
  reason?: string;
  createdAt: number;
  expiresAt: number;
  link: string;
  /** The canonical request in base64url, the value that a device signs. A device change has an entry here too, with an empty `nodeId`. */
  nonce: string;
  /** The node takes only device tickets: authentik cannot approve there. */
  deviceOnly: boolean;
};

export const listSudoRequests = () => request<SudoRequest[]>("GET", "/api/sudo/requests");
export const denySudoRequest = (id: string) =>
  request<void>("POST", `/api/sudo/requests/${encodeURIComponent(id)}/deny`);
