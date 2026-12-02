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
};

export const listSudoRequests = () => request<SudoRequest[]>("GET", "/api/sudo/requests");
export const denySudoRequest = (id: string) =>
  request<void>("POST", `/api/sudo/requests/${encodeURIComponent(id)}/deny`);
