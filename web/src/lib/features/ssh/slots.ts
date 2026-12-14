import { beginSlot, type NewSlot } from "./api";
import { longEnough, TOO_SHORT } from "./passphrase";
import { registerPasskey, unlockWithPasskey } from "./prf";
import { passphraseUnlock } from "./unlock";

// The making of a new unlock slot, shared by the setup, a new slot, the recovery and the move to the vault. The hub
// gives the id and the salt of the slot first. The secret for that salt comes from the new passkey, or is the typed
// passphrase. The finishing call (setup, add, recovery, move) sends both within five minutes.

/** A new passkey whose creation gave no secret. A second tap, on a button, gets it. */
export type UntestedPasskey = { id: string; salt: string; credentialId: string };

export type PasskeyStart =
  { kind: "slot"; slot: NewSlot } | { kind: "untested"; pending: UntestedPasskey } | { kind: "no-prf" };

/** Registers a new passkey for a new slot. The answer is the slot, a passkey that needs a test tap, or no PRF. */
export async function startPasskeySlot(name: string): Promise<PasskeyStart> {
  const { id, salt } = await beginSlot("prf", name);
  const { credentialId, prf, secret } = await registerPasskey({ salt });
  if (!prf) return { kind: "no-prf" };
  if (secret) return { kind: "slot", slot: { id, secret, credentialId } };
  return { kind: "untested", pending: { id, salt, credentialId } };
}

/** The test tap of a new passkey: its secret for the salt of the slot. */
export async function testPasskeySlot(pending: UntestedPasskey): Promise<NewSlot> {
  const secret = await unlockWithPasskey(pending.credentialId, pending.salt);
  return { id: pending.id, secret, credentialId: pending.credentialId };
}

/** A slot for a passkey that exists already, such as the passkey of a hub that moves to the vault: one tap. */
export async function existingPasskeySlot(credentialId: string, name: string): Promise<NewSlot> {
  const { id, salt } = await beginSlot("prf", name);
  return { id, secret: await unlockWithPasskey(credentialId, salt), credentialId };
}

/** A passphrase slot. The text must be long enough (see `passphrase.ts`). */
export async function passphraseSlot(name: string, passphrase: string): Promise<NewSlot> {
  if (!longEnough(passphrase)) throw new Error(TOO_SHORT);
  const { id } = await beginSlot("passphrase", name);
  return { id, secret: passphraseUnlock(passphrase).secret };
}

/** A short name for a new passkey slot, from the device that makes it. */
export function deviceName(): string {
  const agent = globalThis.navigator?.userAgent ?? "";
  if (/iPhone|iPad/.test(agent)) return "iPhone or iPad";
  if (/Android/.test(agent)) return "Android";
  if (/Mac/.test(agent)) return "Mac";
  if (/Windows/.test(agent)) return "Windows";
  return "Passkey";
}
