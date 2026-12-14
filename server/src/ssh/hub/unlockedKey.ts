import { createPrivateKey, sign as edSign } from "node:crypto";
import { keyFingerprint, publicKeyBlob } from "../agentproto";

// The PKCS8 prefix of an Ed25519 private key. The 32 byte seed follows.
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/** A key in memory. `destroy` overwrites the private key bytes with zeros, and then `sign` throws. */
export interface UnlockedKey {
  fingerprint: string;
  publicBlob: Uint8Array;
  sign(data: Uint8Array): Uint8Array;
  destroy(): void;
}

function privateKeyOf(seed: Uint8Array) {
  const der = Buffer.concat([ED25519_PKCS8, seed]);

  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

/** The key in memory. It takes over `seed`, and `destroy` zeroes it. */
export function unlockedKey(seed: Uint8Array, raw: Uint8Array): UnlockedKey {
  const blob = publicKeyBlob(raw);
  let destroyed = false;

  return {
    fingerprint: keyFingerprint(blob),
    publicBlob: blob,
    sign(data) {
      if (destroyed) throw new Error("the key was destroyed");
      // The key object is made for this call only, so that zeroing the seed really ends the use of the key.
      return new Uint8Array(edSign(null, data, privateKeyOf(seed)));
    },
    destroy() {
      destroyed = true;
      seed.fill(0);
    },
  };
}
