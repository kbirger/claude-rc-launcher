import { logToken } from "../../roles";
import { TargetError } from "../TargetStore";
import type { GrantStore } from "./GrantStore";
import type { SshKeys } from "./SshKeys";
import type { SeedProof, UnlockSecret } from "./SshKeyStore";
import { DEVICE_SECRET_LEN } from "./SshVaultStore";
import type { NewSlot, UnlockSlotInfo, UnlockSlotType } from "./SshVaultStore";
import { newRecovery } from "./wrap";

/** A passphrase that is set (not typed to unlock) needs at least this many characters (code points). */
export const MIN_PASSPHRASE = 12;

export interface SshUnlockServiceDeps {
  keys: SshKeys;
  grants: Pick<GrantStore, "endWhere">;
  /** Where the audit lines go. */
  audit: (line: string) => void;
}

/**
 * The secret of a new slot: a passphrase needs at least MIN_PASSPHRASE characters, and a device secret has exactly
 * DEVICE_SECRET_LEN bytes. The text is never echoed.
 */
export function needValidSecret(type: UnlockSlotType, secret: Uint8Array): void {
  if (type === "device" && secret.length !== DEVICE_SECRET_LEN)
    throw new TargetError(400, `a device secret has ${DEVICE_SECRET_LEN} bytes`);
  if (type !== "passphrase") return;
  // The decoder drops a leading byte order mark (U+FEFF), so it is not counted. The web counts the same way.
  let count = 0;
  for (const _point of new TextDecoder().decode(secret)) count++;
  if (count < MIN_PASSPHRASE) throw new TargetError(400, `the passphrase needs at least ${MIN_PASSPHRASE} characters`);
}

const slotText = (slot: Pick<UnlockSlotInfo, "id" | "type" | "name">): string =>
  `slot=${logToken(slot.id)} type=${slot.type} name=${logToken(slot.name)}`;

/**
 * The unlock slots of SSH delegation: the setup, a new slot, the removal of a slot, the rotation of the vault, the
 * recovery and the move from `keys.json`. Each change writes one audit line, which names the slot and never holds a
 * secret, a salt or a sealed value. A rotation and a recovery end every active grant: they follow a lost or stolen
 * unlock, and a grant that it approved must not outlive it.
 */
export class SshUnlockService {
  constructor(private readonly deps: SshUnlockServiceDeps) {}

  /** The id and the salt of a new slot. */
  beginSlot(type: UnlockSlotType, name: string): { id: string; salt: string } {
    return this.deps.keys.beginSlot(type, name);
  }

  /** The first setup. Returns the recovery code, which the hub never keeps. */
  async setup(slot: NewSlot, by: string): Promise<{ recoveryCode: string }> {
    this.needLong(slot);
    const recovery = newRecovery();
    await this.deps.keys.setup({ slot, recoveryPublicKey: recovery.publicKey });
    const made = this.deps.keys.slots().at(0);
    this.deps.audit(`audit ssh setup user=${logToken(by)}${made ? ` ${slotText(made)}` : ""}`);
    return { recoveryCode: recovery.code };
  }

  async addSlot(input: { slot: NewSlot; unlock: UnlockSecret }, by: string): Promise<UnlockSlotInfo> {
    this.needLong(input.slot);
    const made = await this.deps.keys.addSlot(input);
    this.deps.audit(`audit ssh slot added user=${logToken(by)} ${slotText(made)}`);
    return made;
  }

  async removeSlot(id: string, unlock: UnlockSecret, by: string): Promise<void> {
    const gone = this.deps.keys.slots().find((slot) => slot.id === id);
    await this.deps.keys.removeSlot(id, unlock);
    this.deps.audit(`audit ssh slot removed user=${logToken(by)} ${gone ? slotText(gone) : `slot=${logToken(id)}`}`);
  }

  async rotate(unlock: UnlockSecret, by: string): Promise<void> {
    await this.deps.keys.rotate(unlock);
    this.endGrants();
    const kept = this.deps.keys.slots().at(0);
    this.deps.audit(`audit ssh vault rotated user=${logToken(by)}${kept ? ` kept ${slotText(kept)}` : ""}`);
  }

  async recover(input: { code: string; slot: NewSlot }, by: string): Promise<UnlockSlotInfo> {
    this.needLong(input.slot);
    const made = await this.deps.keys.recover(input);
    this.endGrants();
    this.deps.audit(`audit ssh recovery user=${logToken(by)} ${slotText(made)}`);
    return made;
  }

  async migrate(input: { proof: SeedProof; slot: NewSlot }, by: string): Promise<UnlockSlotInfo> {
    this.needLong(input.slot);
    const made = await this.deps.keys.migrate(input.proof, input.slot);
    const how = "code" in input.proof ? "code" : "passphrase" in input.proof ? "passphrase" : "passkey";
    this.deps.audit(`audit ssh vault migrated user=${logToken(by)} with=${how} ${slotText(made)}`);
    return made;
  }

  /** The length rule of a new passphrase or device slot, by the type that `beginSlot` gave the slot. */
  private needLong(slot: NewSlot): void {
    needValidSecret(this.deps.keys.pendingSlot(slot.id).type, slot.secret);
  }

  private endGrants(): void {
    this.deps.grants.endWhere((grant) => grant.state === "active", "revoked");
  }
}
