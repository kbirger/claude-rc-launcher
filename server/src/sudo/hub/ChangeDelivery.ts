import type { HostClient } from "../../hosts";
import { isObject } from "../../shared/requests";
import type { NodeChangeState } from "./SudoDeviceStore";

const APPLY_PATH = "/api/sudo/devices/apply";
const APPLY_TIMEOUT_MS = 30_000;

/** An answer of the helper (200), or a refusal of the ticket form (400). */
const ANSWERED = new Set([200, 400]);

/** The state of an answer of the node. Anything that is not an answer of the helper leaves the node waiting. */
function stateOf(status: number, body: unknown): NodeChangeState {
  if (!ANSWERED.has(status) || !isObject(body)) return "waiting";
  if (status === 200 && (body.result === "applied" || body.result === "already")) return body.result;

  return typeof body.error === "string" ? { refused: body.error } : "waiting";
}

/**
 * Carries the ticket of a change to one node: `POST /api/sudo/devices/apply`. The helper of the node checks the ticket
 * itself. A lost connection, an unknown host or an odd answer leaves the node `waiting`, so that a later try can send
 * the same ticket again: the node answers `already` to a ticket it applied.
 */
export class ChangeDelivery {
  constructor(private readonly client: (hostId: string) => HostClient | undefined) {}

  async send(hostId: string, ticket: string): Promise<NodeChangeState> {
    const node = this.client(hostId);
    if (!node) return "waiting";

    try {
      const reply = await node.call("POST", APPLY_PATH, { json: { ticket }, timeoutMs: APPLY_TIMEOUT_MS });
      return stateOf(reply.status, reply.body);
    } catch {
      return "waiting";
    }
  }
}
