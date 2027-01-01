import { getUnlockInfo, type SshStatus, type TargetSalt, type Unlock, type UnlockSlotType } from "./api";
import { inAppShell } from "../../shared/appshell";
import { PASSKEY_USE_IN_APP, toBase64Url, unlockWithAnyPasskey, unlockWithPasskey } from "./prf";

/** The name of each type of unlock slot, as the list of unlock methods shows it. */
export const SLOT_TYPE_LABEL: Record<UnlockSlotType, string> = {
  prf: "Passkey",
  passphrase: "Passphrase",
  device: "Phone app",
};

/**
 * The unlock methods that work on this page. `except` leaves out one slot, for the removal of that slot. Inside the app
 * shell no passkey works, because the web view has none.
 */
export function unlockWays(status: SshStatus, except?: string): { passkey: boolean; passphrase: boolean } {
  const passkeys = !inAppShell();
  if (status.vaultVersion !== 2)
    return { passkey: passkeys && status.method === "prf", passphrase: status.method === "passphrase" };
  const slots = (status.slots ?? []).filter((slot) => slot.id !== except);
  return {
    passkey: passkeys && slots.some((slot) => slot.type === "prf"),
    passphrase: slots.some((slot) => slot.type === "passphrase"),
  };
}

export const passphraseUnlock = (passphrase: string): Unlock => ({
  method: "passphrase",
  secret: toBase64Url(new TextEncoder().encode(passphrase)),
});

/** One tap with any passkey slot but `except`. The answer names the passkey, so the hub finds its slot. */
async function passkeyUnlock(except?: string): Promise<Unlock> {
  const { slots } = await getUnlockInfo();
  const passkeys = slots.flatMap((slot) =>
    slot.type === "prf" && slot.id !== except && slot.credentialId
      ? [{ credentialId: slot.credentialId, salt: slot.salt }]
      : [],
  );
  const { credentialId, secret } = await unlockWithAnyPasskey(passkeys);
  return { method: "prf", secret, credentialId };
}

/** A hub that has not moved to the vault: one passkey secret for each key, from the salt of that key. */
async function legacyUnlock(status: SshStatus, passphrase: string, salt: () => Promise<TargetSalt>): Promise<Unlock> {
  if (status.method === "prf") {
    if (!status.credentialId) throw new Error("The hub has no passkey on record.");
    const { salt: value } = await salt();
    return { method: "prf", secret: await unlockWithPasskey(status.credentialId, value) };
  }

  if (passphrase === "") throw new Error("Type the passphrase.");
  return passphraseUnlock(passphrase);
}

/**
 * Makes a new unlock for one call. A typed passphrase is used when the hub has a passphrase slot. Otherwise a passkey
 * tap with any passkey slot. A hub that has not moved to the vault takes the salt of the key from `salt`. The secret
 * lives in the return value only. The caller clears its passphrase field when the call ends, whatever the answer.
 */
export async function makeUnlock(
  status: SshStatus,
  passphrase: string,
  salt: () => Promise<TargetSalt>,
  except?: string,
): Promise<Unlock> {
  if (status.vaultVersion !== 2) return legacyUnlock(status, passphrase, salt);
  const ways = unlockWays(status, except);
  if (passphrase !== "" && ways.passphrase) return passphraseUnlock(passphrase);
  if (ways.passkey) return passkeyUnlock(except);
  if (ways.passphrase) throw new Error("Type the passphrase.");
  throw new Error(inAppShell() ? PASSKEY_USE_IN_APP : "No other unlock method is set up.");
}

/** For a call that needs no salt: a hub on the vault never asks for one. */
export const noSalt = (): Promise<TargetSalt> =>
  Promise.reject(new Error("This hub needs its keys moved to the vault."));
