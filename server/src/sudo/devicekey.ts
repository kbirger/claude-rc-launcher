import { createHash } from "node:crypto";

// The public key of a signer device and the names that derive from it. The hub (device changes) and the node install
// (device flags) both use this file, so it sits next to neither.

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
