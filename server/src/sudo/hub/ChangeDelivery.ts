import type { HostClient } from "../../hosts";
import { isObject } from "../../shared/requests";
import type { NodeChangeState } from "./SudoDeviceStore";

const APPLY_PATH = "/api/sudo/devices/apply";
const APPLY_TIMEOUT_MS = 30_000;

/** True when the answer is final: a refusal of the ticket form by the node route (400), or of the ticket by the helper. */
function isFinalRefusal(status: number, body: Record<string, unknown>): boolean {
  return status === 400 || (status === 200 && body.refused === true);
}

/**
 * The state of an answer of the node. Only a refusal of the ticket itself is final. Anything else, also an error of the
 * helper without `refused: true` (a timeout, a locked or unsaved elevate.json), leaves the node waiting.
 */
function stateOf(status: number, body: unknown): NodeChangeState {
  if (!isObject(body)) return "waiting";
  if (status === 200 && (body.result === "applied" || body.result === "already")) return body.result;

  return typeof body.error === "string" && isFinalRefusal(status, body) ? { refused: body.error } : "waiting";
}

/**
 * Carries the ticket of a change to one node: `POST /api/sudo/devices/apply`. The helper of the node checks the ticket
 * itself. A lost connection, an unknown host, an odd answer or an error that may pass leaves the node `waiting`, so
 * that a later try can send the same ticket again: the node answers `already` to a ticket it applied.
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
