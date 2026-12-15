import type { HostClient } from "../../hosts";
import { isObject } from "../../shared/requests";

/** One device that a node reported: its id, name, approver and key fingerprint, never the key. */
export interface ReportedDevice {
  kid: string;
  name: string;
  approver: string;
  fingerprint: string;
}

/** What the hub knows of the signers of one host. `node` is the node name of its `elevate.json`. */
export interface SignerSummary {
  authentik: boolean;
  devices: number;
  /** The ids of the devices that the node reported, never their keys. Missing in an entry that an older hub stored: unknown. */
  kids?: string[];
  /** The devices that the node reported with all four fields. Missing in an entry that an older hub stored. */
  reported?: ReportedDevice[];
  node: string;
  /** When the host last gave this answer, in milliseconds. */
  seenAt: number;
}

export interface SignerCacheDeps {
  client: (hostId: string) => HostClient | undefined;
  /** Keeps the summaries of the hosts with sudo, so that a restart still knows a node that is offline. Never rejects. */
  save: (summaries: Record<string, SignerSummary>) => Promise<void>;
  now: () => number;
}

/** `GET /api/sudo/signers` of a node. The answer has the node name, authentik and the devices. */
const SIGNERS_PATH = "/api/sudo/signers";
const SIGNERS_TIMEOUT_MS = 10_000;

/** Reads the summary of an answer, or undefined when the shape is wrong. */
function summaryOf(body: unknown, seenAt: number): SignerSummary | undefined {
  if (!isObject(body)) return undefined;
  const { node, authentik, devices } = body;
  if (typeof node !== "string" || node === "" || typeof authentik !== "boolean" || !Array.isArray(devices))
    return undefined;

  const kids = devices.flatMap((device: unknown) =>
    isObject(device) && typeof device.kid === "string" ? [device.kid] : [],
  );

  return { authentik, devices: devices.length, kids, reported: devices.flatMap(reportedOf), node, seenAt };
}

/** The device of an answer with its four fields, never more; none when a field is missing. */
function reportedOf(device: unknown): ReportedDevice[] {
  if (!isObject(device)) return [];
  const { kid, name, approver, fingerprint } = device;
  if (![kid, name, approver, fingerprint].every((field) => typeof field === "string")) return [];

  return [{ kid, name, approver, fingerprint } as ReportedDevice];
}

/**
 * The signers of each host, as its node last reported them. `null`: the node answered that it has no sudo (404). A
 * host that does not answer keeps its last summary, also over a restart of the hub (decision 10: a node with sudo gets
 * every change, and an offline node gets it when it comes back). The hub never decides trust from this: it only picks
 * the nodes of a change and the approval paths to offer.
 */
export class SignerCache {
  private readonly entries = new Map<string, SignerSummary | null>();

  constructor(private readonly deps: SignerCacheDeps) {}

  /**
   * The summaries of the last run, read from the store at start. A host that is no longer configured (it left while
   * the hub was stopped) is dropped and the store is written again, so that no change names a node that is gone.
   */
  async restore(summaries: Record<string, SignerSummary>, hostIds: string[]): Promise<void> {
    const known = new Set(hostIds);
    const entries = Object.entries(summaries);

    for (const [hostId, summary] of entries) if (known.has(hostId)) this.entries.set(hostId, { ...summary });
    if (entries.some(([hostId]) => !known.has(hostId))) await this.deps.save(this.withSudo());
  }

  /** Asks every host again. It never rejects. */
  async refresh(hostIds: string[]): Promise<void> {
    await Promise.all(hostIds.map((hostId) => this.refreshHost(hostId)));
  }

  /** Asks one host. It never rejects. */
  async refreshHost(hostId: string): Promise<void> {
    const node = this.deps.client(hostId);
    if (!node) return;
    let entry: SignerSummary | null | undefined;

    try {
      const reply = await node.call("GET", SIGNERS_PATH, { timeoutMs: SIGNERS_TIMEOUT_MS });
      entry = reply.status === 404 ? null : summaryOf(reply.status === 200 ? reply.body : undefined, this.deps.now());
    } catch {
      // Unreachable: the host keeps what it had.
    }

    if (entry !== undefined) await this.set(hostId, entry);
  }

  async forget(hostId: string): Promise<void> {
    if (this.entries.delete(hostId)) await this.deps.save(this.withSudo());
  }

  /** Each host that answered: its summary, or null when it has no sudo. */
  signers(): Record<string, SignerSummary | null> {
    return Object.fromEntries([...this.entries].map(([hostId, summary]) => [hostId, summary && { ...summary }]));
  }

  /** The hosts with sudo and their node names. */
  sudoHosts(): { hostId: string; node: string }[] {
    return [...this.entries].flatMap(([hostId, summary]) => (summary ? [{ hostId, node: summary.node }] : []));
  }

  /** Keeps an answer. A host that was removed while its answer was on the way has no client: it stays out. */
  private async set(hostId: string, entry: SignerSummary | null): Promise<void> {
    if (!this.deps.client(hostId)) return;
    this.entries.set(hostId, entry);
    await this.deps.save(this.withSudo());
  }

  private withSudo(): Record<string, SignerSummary> {
    return Object.fromEntries([...this.entries].flatMap(([hostId, summary]) => (summary ? [[hostId, summary]] : [])));
  }
}
