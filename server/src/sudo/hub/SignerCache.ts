import type { HostClient } from "../../hosts";
import { isObject } from "../../shared/requests";

/** What the hub knows of the signers of one host. `node` is the node name of its `elevate.json`. */
export interface SignerSummary {
  authentik: boolean;
  devices: number;
  node: string;
}

/** `GET /api/sudo/signers` of a node. The answer has the node name, authentik and the devices. */
const SIGNERS_PATH = "/api/sudo/signers";
const SIGNERS_TIMEOUT_MS = 10_000;

/** Reads the summary of an answer, or undefined when the shape is wrong. */
function summaryOf(body: unknown): SignerSummary | undefined {
  if (!isObject(body)) return undefined;
  const { node, authentik, devices } = body;
  if (typeof node !== "string" || node === "" || typeof authentik !== "boolean" || !Array.isArray(devices))
    return undefined;

  return { authentik, devices: devices.length, node };
}

/**
 * The signers of each host, as its node last reported them. `null`: the node answered that it has no sudo (404). A
 * host that did not answer keeps what it had, or has no entry. The hub never decides trust from this: it only picks the
 * nodes of a change and the approval paths to offer.
 */
export class SignerCache {
  private readonly entries = new Map<string, SignerSummary | null>();

  constructor(private readonly client: (hostId: string) => HostClient | undefined) {}

  /** Asks every host again. It never rejects. */
  async refresh(hostIds: string[]): Promise<void> {
    await Promise.all(hostIds.map((hostId) => this.refreshHost(hostId)));
  }

  /** Asks one host. It never rejects. */
  async refreshHost(hostId: string): Promise<void> {
    const node = this.client(hostId);
    if (!node) return;

    try {
      const reply = await node.call("GET", SIGNERS_PATH, { timeoutMs: SIGNERS_TIMEOUT_MS });
      if (reply.status === 404) this.entries.set(hostId, null);
      const summary = reply.status === 200 ? summaryOf(reply.body) : undefined;
      if (summary) this.entries.set(hostId, summary);
    } catch {
      // Unreachable: the host keeps what it had.
    }
  }

  forget(hostId: string): void {
    this.entries.delete(hostId);
  }

  /** Each host that answered: its summary, or null when it has no sudo. */
  signers(): Record<string, SignerSummary | null> {
    return Object.fromEntries([...this.entries].map(([hostId, summary]) => [hostId, summary && { ...summary }]));
  }

  /** The hosts with sudo and their node names. */
  sudoHosts(): { hostId: string; node: string }[] {
    return [...this.entries].flatMap(([hostId, summary]) => (summary ? [{ hostId, node: summary.node }] : []));
  }
}
