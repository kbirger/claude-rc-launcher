/**
 * A sudo request that waits for the owner. It holds no command field and no verifier. `link` is empty until the link is
 * made. The link holds the nonce, so it goes to admins only and is never shown as text.
 */
export interface PendingSudo {
  id: string;
  nodeId: string;
  requestId: string;
  instanceId: string;
  reason?: string;
  createdAt: number;
  expiresAt: number;
  link: string;
}

/** A stored entry. The verifier stays inside the hub: `list` never gives it out. The nonce goes out only in the link. */
export interface SudoEntry {
  pending: PendingSudo;
  codeVerifier: string;
  nonce: string;
  /** True once the request push went out, so that an end knows to close it. */
  pushed: boolean;
  /** True while a callback works on the entry: a second callback finds nothing. */
  claimed: boolean;
  timer?: unknown;
  /**
   * True for the approval of a device change. It has no node and no instance: its ticket goes to the change service,
   * it is not in `list`, and a node that goes away does not end it.
   */
  change?: boolean;
}

/** The pending sudo requests, by id. */
export class SudoPending {
  private readonly entries = new Map<string, SudoEntry>();

  add(entry: SudoEntry): void {
    this.entries.set(entry.pending.id, entry);
  }

  get(id: string): SudoEntry | undefined {
    return this.entries.get(id);
  }

  remove(id: string): SudoEntry | undefined {
    const entry = this.entries.get(id);
    this.entries.delete(id);
    return entry;
  }

  find(nodeId: string, requestId: string): SudoEntry | undefined {
    return this.where(
      (entry) => !entry.change && entry.pending.nodeId === nodeId && entry.pending.requestId === requestId,
    )[0];
  }

  where(test: (entry: SudoEntry) => boolean): SudoEntry[] {
    return [...this.entries.values()].filter(test);
  }

  /** The sudo requests that are ready for the owner (the link exists), without the secrets. No device change. */
  list(): PendingSudo[] {
    return [...this.entries.values()]
      .filter((entry) => entry.pending.link !== "" && !entry.change)
      .map((entry) => ({ ...entry.pending }));
  }
}
