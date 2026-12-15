import { request } from "../../../shared/http";

// One function for each route of the hub at `/api/sudo/devices` (admin only). Nothing here is a secret: a key is the
// public half of a device key, and a nonce is the canonical change that the phone shows.

/** The public key of a device, a JWK of P-256. */
export type DeviceKey = { crv: "P-256"; kty: "EC"; x: string; y: string };

export type EnrolledDevice = {
  kid: string;
  name: string;
  approver: string;
  key: DeviceKey;
  fingerprint: string;
  /** In milliseconds. */
  addedAt: number;
};

/** What one node did with a change. `waiting`: not delivered yet. */
export type NodeChangeState = "waiting" | "applied" | "already" | "expired" | { refused: string };

export type DeviceChange = {
  id: string;
  op: "device-add" | "device-remove";
  device: { kid: string; name?: string; approver?: string; key?: DeviceKey };
  /** The node names of the change. */
  nodes: string[];
  /** Each host id on the hub to its node name. */
  hosts: Record<string, string>;
  nonce: string;
  /** The end of the change, in seconds. */
  exp: number;
  createdAt: number;
  by: string;
  state: "pending" | "approved" | "denied" | "expired";
  reason?: string;
  /** The state of each host id. */
  perNode: Record<string, NodeChangeState>;
  /** An add also has the fingerprint of its key, in full and in four groups of four. */
  fingerprint?: string;
  shortFingerprint?: string;
};

/** The signers that a host last reported. `null`: the host has no sudo. A host that never answered is missing. */
export type NodeSigners = { authentik: boolean; devices: number; node: string; kids?: string[] };

export type DeviceOverview = {
  devices: EnrolledDevice[];
  changes: DeviceChange[];
  nodes: Record<string, NodeSigners | null>;
};

export const listDevices = () => request<DeviceOverview>("GET", "/api/sudo/devices");
export const addDevice = (body: { name: string; approver?: string; key: DeviceKey }) =>
  request<DeviceChange>("POST", "/api/sudo/devices", body);
export const removeDevice = (kid: string) =>
  request<DeviceChange>("DELETE", `/api/sudo/devices/${encodeURIComponent(kid)}`);
export const denyChange = (id: string) =>
  request<void>("POST", `/api/sudo/devices/changes/${encodeURIComponent(id)}/deny`);
