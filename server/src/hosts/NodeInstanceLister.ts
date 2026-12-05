import { LOCAL_HOST } from "../shared/hostid";
import type { HostRegistry } from "./HostRegistry";

export interface InstanceName {
  id: string;
  name: string;
}

const REMOTE_TIMEOUT_MS = 3000;

/**
 * The names of the instances of a node, for a message that names an instance (a push, a sudo page). The host `local`
 * answers from the process. Any other host answers over its client.
 */
export class NodeInstanceLister {
  constructor(
    private readonly registry: Pick<HostRegistry, "get">,
    private readonly listLocal: () => Promise<InstanceName[]>,
  ) {}

  /**
   * The instances of the node, or `undefined` when the node is unknown. A reply that is not a list gives an empty list.
   * A call that fails or takes more than 3 seconds fails the promise.
   */
  list(nodeId: string): Promise<InstanceName[]> | undefined {
    if (nodeId === LOCAL_HOST) return this.listLocal();
    const client = this.registry.get(nodeId)?.client;
    if (!client) return undefined;

    return client.call("GET", "/api/instances", { timeoutMs: REMOTE_TIMEOUT_MS }).then((reply) => {
      const ok = reply.status >= 200 && reply.status < 300;
      return ok && Array.isArray(reply.body) ? (reply.body as InstanceName[]) : [];
    });
  }
}
