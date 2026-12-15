import { fingerprint, shortFingerprint } from "./change";
import type { SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice } from "./SudoDeviceStore";

/**
 * A change as the routes give it out: never its ticket, which is a signed approval. An add also carries the full and
 * the short fingerprint of its key, so that the owner can compare them with the device.
 */
export type PublicChange = Omit<ChangeRecord, "ticket"> & { fingerprint?: string; shortFingerprint?: string };

/** The signers of a host without the time it was seen. */
export type NodeSigners = Pick<SignerSummary, "authentik" | "devices" | "kids" | "node">;

/** `GET /api/sudo/devices`. */
export interface DeviceOverview {
  devices: EnrolledDevice[];
  changes: PublicChange[];
  nodes: Record<string, NodeSigners | null>;
}

export function publicChange(record: ChangeRecord): PublicChange {
  const { ticket: _ticket, ...rest } = record;
  if (!("key" in record.device)) return rest;
  const full = fingerprint(record.device.key);

  return { ...rest, fingerprint: full, shortFingerprint: shortFingerprint(full) };
}
