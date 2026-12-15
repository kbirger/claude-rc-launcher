import { createHash } from "node:crypto";

// The version 3 request of the elevate helper: a change of the pinned devices of a list of nodes. The helper accepts a
// change only in its canonical form, byte for byte, so this file makes exactly what Go's encoder makes (see
// elevate/internal/request/change.go and its vectors in testdata/change-vectors.json).

/** The public key of a device, as a JWK of P-256. */
export interface DeviceKey {
  crv: "P-256";
  kty: "EC";
  x: string;
  y: string;
}

/** The key with only its four members, in the canonical order crv, kty, x, y. */
export function publicKeyOf(key: DeviceKey): DeviceKey {
  // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
  return { crv: key.crv, kty: key.kty, x: key.x, y: key.y };
}

export type ChangeOp = "device-add" | "device-remove";

/** The device of an add. */
export interface AddedDevice {
  kid: string;
  name: string;
  approver: string;
  key: DeviceKey;
}

/** The device of a removal: only its id. */
export interface RemovedDevice {
  kid: string;
}

export interface ChangeRequest {
  v: 3;
  op: ChangeOp;
  /** The node names of `elevate.json`, not the host ids of the hub. */
  nodes: string[];
  device: AddedDevice | RemovedDevice;
  /** 16 random bytes in base64url without padding. */
  rand: string;
  /** The end of the change, in seconds. */
  exp: number;
}

/** The longest canonical change that the helper takes. */
export const MAX_CHANGE_BYTES = 16_384;
/** The longest life of a change, in seconds. */
export const MAX_CHANGE_LIFE_SECONDS = 86_400;

/** The device of a change with its fields in the canonical order. A removal holds only `kid`. */
function orderedDevice(device: AddedDevice | RemovedDevice): Record<string, unknown> {
  if (!("key" in device)) return { kid: device.kid };
  const { kid, name, approver, key } = device;

  return { kid, name, approver, key: publicKeyOf(key) };
}

/**
 * The canonical text of a change: the keys v, op, nodes, device, rand, exp in this order, with no spaces. Go's encoder
 * (with HTML escaping off) also escapes U+2028 and U+2029, which `JSON.stringify` leaves as they are. The other
 * differences are control characters and lone surrogates, which `sendableText` refuses before a change is made.
 */
export function canonicalChange(change: ChangeRequest): string {
  const ordered = {
    // eslint-disable-next-line id-length -- `v` is the version field of the request format
    v: change.v,
    op: change.op,
    nodes: change.nodes,
    device: orderedDevice(change.device),
    rand: change.rand,
    exp: change.exp,
  };

  return JSON.stringify(ordered).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

/** The nonce of a change: its canonical bytes in base64url, without padding. */
export function encodeChange(change: ChangeRequest): string {
  return Buffer.from(canonicalChange(change), "utf8").toString("base64url");
}

/** The lowercase hex SHA-256 of `{"crv","kty","x","y"}` in that order, without spaces. The helper computes the same. */
export function fingerprint(key: DeviceKey): string {
  const text = JSON.stringify(publicKeyOf(key));

  return createHash("sha256").update(text).digest("hex");
}

/** The id of a device: `d-` and the first 16 hex characters of its fingerprint. */
export function deviceId(key: DeviceKey): string {
  return `d-${fingerprint(key).slice(0, 16)}`;
}

/** The first 16 hex characters of a fingerprint, in four groups of four. The UI and the phone show this. */
export function shortFingerprint(full: string): string {
  return (full.slice(0, 16).match(/.{1,4}/g) ?? []).join(" ");
}

// Control characters (C0 and DEL) encode differently in Go and in JSON.stringify, so a change never holds one.
// eslint-disable-next-line no-control-regex -- the pattern exists to find control characters
const CONTROL = /[\u0000-\u001f\u007f]/;

/** True when text holds no control character and no lone surrogate, so that Go and the hub encode it the same. */
export function sendableText(text: string): boolean {
  return text.isWellFormed() && !CONTROL.test(text);
}
