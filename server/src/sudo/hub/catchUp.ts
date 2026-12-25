import type { SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice } from "./SudoDeviceStore";

// A node that gets sudo devices after a device was added never received that add: a change is signed for the nodes
// that it names, so it cannot be replayed to a node that came later. The hub finds such nodes here and begins a new add
// of the enrolled device for them alone. The owner approves it once, with a signer that the node already trusts.

/** The `by` of an add that the hub began by itself for the nodes that miss a device. */
export const CATCH_UP_BY = "hub (catch-up)";

/** An enrolled device that nodes with sudo do not report. Host ids, in host order. */
export interface MissingDevice {
  kid: string;
  /** The nodes that miss the device and trust a signer that can approve the add: authentik or another device. */
  hosts: string[];
  /** The nodes that miss the device and trust nothing that could approve its add: only their install can pin it. */
  unapprovable: string[];
}

export interface MissingInput {
  devices: EnrolledDevice[];
  signers: Record<string, SignerSummary | null>;
  changes: ChangeRecord[];
}

/** True when an approved add of `kid` still carries its ticket to `hostId`: the node gets the device without a new add. */
function addOnTheWay(changes: ChangeRecord[], kid: string, hostId: string): boolean {
  return changes.some(
    (record) =>
      record.op === "device-add" &&
      record.device.kid === kid &&
      record.state === "approved" &&
      record.perNode[hostId] === "waiting",
  );
}

/** True when the node can check an approval of an add of `kid`: it has authentik, or it pins another device. */
export function canApprove(summary: SignerSummary, kid: string): boolean {
  return summary.authentik || (summary.kids ?? []).some((each) => each !== kid);
}

/** The host ids of the nodes that report their device ids and lack `kid`, and that no approved add is on its way to. */
function hostsWithout(kid: string, input: MissingInput): [string, SignerSummary][] {
  return Object.entries(input.signers).flatMap(([hostId, summary]): [string, SignerSummary][] => {
    if (!summary?.kids || summary.kids.includes(kid)) return [];

    return addOnTheWay(input.changes, kid, hostId) ? [] : [[hostId, summary]];
  });
}

/**
 * The enrolled devices that some node with sudo lacks. A node whose device ids are unknown (a summary that an older
 * hub stored) is not judged. A device with a pending change is left out: that change decides first.
 */
export function missingDevices(input: MissingInput): MissingDevice[] {
  const pendingKids = new Set(
    input.changes.filter((record) => record.state === "pending").map((record) => record.device.kid),
  );

  return input.devices.flatMap((device): MissingDevice[] => {
    if (pendingKids.has(device.kid)) return [];
    const lacking = hostsWithout(device.kid, input);
    if (lacking.length === 0) return [];
    const hosts = lacking.filter(([, summary]) => canApprove(summary, device.kid)).map(([hostId]) => hostId);
    const unapprovable = lacking.filter(([, summary]) => !canApprove(summary, device.kid)).map(([hostId]) => hostId);

    return [{ kid: device.kid, hosts, unapprovable }];
  });
}
