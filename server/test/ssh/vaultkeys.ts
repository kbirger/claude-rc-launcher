import { SshKeys } from "../../src/ssh/hub/SshKeys";
import { SshKeyStore } from "../../src/ssh/hub/SshKeyStore";
import type { UnlockSecret } from "../../src/ssh/hub/SshKeyStore";
import { SshVaultStore } from "../../src/ssh/hub/SshVaultStore";
import { newRecovery } from "../../src/ssh/hub/wrap";

/** Keys over two stores in memory, not set up. */
export function memoryKeys(): SshKeys {
  return new SshKeys(new SshKeyStore(), new SshVaultStore(), () => Promise.resolve());
}

/** Sets up `keys` with one slot that `unlock` opens. Returns the recovery code. */
export async function setUpVault(keys: SshKeys, unlock: UnlockSecret, name = "first"): Promise<string> {
  const recovery = newRecovery();
  const { id } = keys.beginSlot(unlock.method, name);
  await keys.setup({
    slot: {
      id,
      secret: unlock.secret,
      ...(unlock.credentialId === undefined ? {} : { credentialId: unlock.credentialId }),
    },
    recoveryPublicKey: recovery.publicKey,
  });
  return recovery.code;
}

/** Keys in memory, set up with one slot that `unlock` opens. */
export async function vaultKeys(unlock: UnlockSecret): Promise<{ keys: SshKeys; recoveryCode: string }> {
  const keys = memoryKeys();
  return { keys, recoveryCode: await setUpVault(keys, unlock) };
}
