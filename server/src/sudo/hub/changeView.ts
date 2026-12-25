import type { MissingDevice } from "./catchUp";
import { fingerprint, shortFingerprint } from "./change";
import type { ReportedDevice, SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice } from "./SudoDeviceStore";

/**
 * A change as the routes give it out: never its ticket, which is a signed approval. An add also carries the full and
 * the short fingerprint of its key, so that the owner can compare them with the device.
 */
export type PublicChange = Omit<ChangeRecord, "ticket"> & { fingerprint?: string; shortFingerprint?: string };

/** The signers of a host without the time it was seen. */
export type NodeSigners = Pick<SignerSummary, "authentik" | "devices" | "kids" | "node">;

/**
 * A device that nodes report and the hub has not enrolled: pinned at the install of a node, or a device whose removal
 * the hub approved but no node applied. `hosts` are the host ids of the nodes that report it. It has no key.
 */
export interface PinnedDevice extends ReportedDevice {
  hosts: string[];
}

/** `GET /api/sudo/devices`. */
export interface DeviceOverview {
  devices: EnrolledDevice[];
  /** The devices that nodes report and the hub has not enrolled. */
  pinned: PinnedDevice[];
  /** The enrolled devices that nodes with sudo miss, because they got sudo devices after the add. */
  missing: MissingDevice[];
  changes: PublicChange[];
  nodes: Record<string, NodeSigners | null>;
}

/**
 * The devices that the nodes report and that are not in `enrolled`, once each, with the hosts that report them. The
 * name, approver and fingerprint come from the first host that reports the device, in host order.
 */
export function pinnedDevices(enrolled: EnrolledDevice[], nodes: Record<string, SignerSummary | null>): PinnedDevice[] {
  const known = new Set(enrolled.map((device) => device.kid));
  const pinned = new Map<string, PinnedDevice>();

  for (const [hostId, summary] of Object.entries(nodes)) {
    for (const device of summary?.reported ?? []) {
      if (known.has(device.kid)) continue;
      const entry = pinned.get(device.kid) ?? { ...device, hosts: [] };
      entry.hosts.push(hostId);
      pinned.set(device.kid, entry);
    }
  }

  return [...pinned.values()];
}

export function publicChange(record: ChangeRecord): PublicChange {
  const { ticket: _ticket, ...rest } = record;
  if (!("key" in record.device)) return rest;
  const full = fingerprint(record.device.key);

  return { ...rest, fingerprint: full, shortFingerprint: shortFingerprint(full) };
}
