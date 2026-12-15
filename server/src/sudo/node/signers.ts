/** One device that may sign a sudo ticket. The elevate helper holds the list. */
export interface SignerDevice {
  kid: string;
  name: string;
  approver: string;
  fingerprint: string;
}

/**
 * The signers of this node: whether authentik signs, and the devices. `node` is the node name of `elevate.json`: the
 * hub puts it in the node list of a device change, because a ticket works only on the node that it names.
 */
export interface SignerList {
  node: string;
  authentik: boolean;
  devices: SignerDevice[];
}

/**
 * The answer to a device change: it was made now (`applied`), or it was in place already (`already`). An error with
 * `refused: true` is a final refusal of the ticket by the helper (its check failed, or the node decided against the
 * change); the hub records it. Any other error may pass (a timeout, a locked or unsaved config), and the hub sends the
 * ticket again.
 */
export type ApplyOutcome = { result: "applied" | "already" } | { error: string; refused?: true };

/**
 * What a node can say of its signers: the list; `none`, the node has no sudo (no helper, no config, not root, or a
 * helper from before the device signers); or `unavailable`, the helper cannot answer now (a timeout, a lock, a service
 * that restarts). The hub drops a node from the changes only on `none`.
 */
export type SignerListing =
  { kind: "signers"; list: SignerList } | { kind: "none"; reason: string } | { kind: "unavailable"; reason: string };

/** The reason of a helper whose list has no node name, or that has no devices mode. */
export const OLD_HELPER = "the elevate helper is from before the device signers";

/** The listing of an answer: its signers, or `none` when the shape is that of an older helper. */
export function signerListingOf(value: unknown): SignerListing {
  const list = signerListOf(value);

  return list ? { kind: "signers", list } : { kind: "none", reason: OLD_HELPER };
}

/**
 * The signers of a node, kept by the elevate helper. The platform folders implement it: a Linux node runs the helper,
 * a Windows node asks the elevate service.
 */
export interface ElevateSigners {
  /** The signers, or why there are none. */
  list(): Promise<SignerListing>;
  /** Applies a device change that a signed ticket carries. */
  apply(ticket: string): Promise<ApplyOutcome>;
}

/** Reads one device of an answer, or undefined when the shape is wrong. */
function deviceOf(value: unknown): SignerDevice | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { kid, name, approver, fingerprint } = value as Record<string, unknown>;
  if (![kid, name, approver, fingerprint].every((field) => typeof field === "string")) return undefined;

  return { kid, name, approver, fingerprint } as SignerDevice;
}

function isNodeName(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Reads the list of an answer of the helper or the service. Other fields, such as `issuer`, are left out. */
export function signerListOf(value: unknown): SignerList | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { node, authentik, devices } = value as Record<string, unknown>;
  if (!isNodeName(node) || typeof authentik !== "boolean" || !Array.isArray(devices)) return undefined;
  const parsed = devices.map(deviceOf);
  if (parsed.some((device) => device === undefined)) return undefined;

  return { node, authentik, devices: parsed as SignerDevice[] };
}

/** `applied` or `already`, else undefined. */
export function applyResultOf(value: unknown): "applied" | "already" | undefined {
  return value === "applied" || value === "already" ? value : undefined;
}
