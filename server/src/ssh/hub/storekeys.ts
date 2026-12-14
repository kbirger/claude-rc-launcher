import { HOST_ID_RE } from "../../shared/hostid";

// The names of the keys of a target in the key stores (`SshKeyStore`, `SshVaultStore`).

/**
 * The slot of a key. `main` is the key of the delegation (the grants). `provisioner` is an optional second key of an
 * external target, which only the maintenance of the script on the target uses. A slot has its own store key, `aad`
 * and fingerprint, so a copy of one slot never opens in the other.
 */
export type KeySlot = "main" | "provisioner";

export const PROVISIONER_PREFIX = "provisioner:";

/** The key of a slot in the maps of a store, and its `aad`: the target id for `main`, `provisioner:<id>` for the other. */
export const slotKey = (targetId: string, slot: KeySlot): string =>
  slot === "main" ? targetId : `${PROVISIONER_PREFIX}${targetId}`;

/** The comment of the public line of a slot. */
export const slotComment = (targetId: string, slot: KeySlot): string =>
  slot === "main" ? `claude-rc:${targetId}` : `claude-rc-provisioner:${targetId}`;

/** True for a store key that is a target id, or `provisioner:` and a target id. */
export const isStoreKey = (key: string): boolean =>
  HOST_ID_RE.test(key) || (key.startsWith(PROVISIONER_PREFIX) && HOST_ID_RE.test(key.slice(PROVISIONER_PREFIX.length)));

export function checkTarget(targetId: string): void {
  if (!HOST_ID_RE.test(targetId)) throw new Error("target id is not valid");
}
