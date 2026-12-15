import { KeyError } from "./KeyError";
import type { SeedProof, SshKeyStore, UnlockSecret } from "./SshKeyStore";
import type {
  NewSlot,
  OtherSlotInfo,
  SshVaultStore,
  UnlockSlotInfo,
  UnlockSlotSalt,
  UnlockSlotType,
} from "./SshVaultStore";
import type { KeySlot } from "./storekeys";
import type { UnlockedKey } from "./unlockedKey";

// The keys of SSH delegation, over the two stores. A hub that was set up before the vault keeps `keys.json`
// (version 1) until the owner moves it to `vault.json` (version 2) with `migrate`. Version 1 still opens keys for
// grants, but makes no new key and has no slots: the owner moves first. A new hub starts at version 2.

export type VaultVersion = 1 | 2;

const needMigration = (): KeyError =>
  new KeyError("needs-migration", "move the SSH keys to the vault first: open SSH access and tap Move the keys");

export class SshKeys {
  private changes = 0;

  constructor(
    private readonly legacy: SshKeyStore,
    private readonly vault: SshVaultStore,
    /** Renames `keys.json` after a migration, so that nothing reads it again. */
    private readonly retireLegacy: () => Promise<void>,
  ) {}

  /**
   * A count of the changes that take an unlock away: a removed slot, a rotation, a recovery, a migration. An approve
   * reads it before and after the open of a key, so that a slot that went away meanwhile does not start a grant.
   */
  epoch(): number {
    return this.changes;
  }

  /** 1 while `keys.json` holds the keys, 2 otherwise. */
  version(): VaultVersion {
    return this.legacy.isSetUp() && !this.vault.isSetUp() ? 1 : 2;
  }

  isSetUp(): boolean {
    return this.vault.isSetUp() || this.legacy.isSetUp();
  }

  /**
   * The unlock method of version 1, or the type of the first slot that is not a phone app. For an older client, which
   * knows only a passkey and a passphrase.
   */
  method(): Exclude<UnlockSlotType, "device"> | undefined {
    if (this.version() === 1) return this.legacy.method();
    return this.vault
      .slots()
      .map((slot) => slot.type)
      .find((type): type is Exclude<UnlockSlotType, "device"> => type !== "device");
  }

  /** The passkey of version 1, or of the first passkey slot. For an older client. */
  credentialId(): string | undefined {
    if (this.version() === 1) return this.legacy.credentialId();
    return this.vault.slots().find((slot) => slot.type === "prf")?.credentialId;
  }

  slots(): UnlockSlotInfo[] {
    return this.version() === 1 ? [] : this.vault.slots();
  }

  /** The slots of types that this release does not know, such as those of a later release. */
  otherSlots(): OtherSlotInfo[] {
    return this.version() === 1 ? [] : this.vault.otherSlots();
  }

  /**
   * What a client needs to make an unlock: the salt of each slot. Version 1 has no slots and gives the salt of each key
   * of `keys.json` instead, for a move to the vault with one passkey tap per key.
   */
  unlockInfo(): { slots: UnlockSlotSalt[]; legacyKeys: { key: string; salt: string }[] } {
    if (this.version() === 1) return { slots: [], legacyKeys: this.legacy.keySalts() };
    return { slots: this.vault.unlockInfo(), legacyKeys: [] };
  }

  /** The keys that wait for a re-wrap of version 1. Version 2 has none. */
  pendingRewraps(slot: KeySlot = "main"): string[] {
    return this.version() === 1 ? this.legacy.pendingRewraps(slot) : [];
  }

  /**
   * The salt for the unlock of a key. Version 1 has one for each key. Version 2 answers the salt of the first slot,
   * for an older client: its unlock has no credential id, and the vault takes it for the one passkey slot.
   */
  async saltFor(targetId: string, slot: KeySlot = "main"): Promise<string> {
    if (this.version() === 1) return this.legacy.saltFor(targetId, slot);
    const first = this.vault.unlockInfo().at(0);
    if (!first) throw new KeyError("not-set-up", "SSH access is not set up");
    return first.salt;
  }

  hasKey(targetId: string, slot: KeySlot = "main"): boolean {
    try {
      this.publicLine(targetId, slot);
      return true;
    } catch {
      return false;
    }
  }

  publicLine(targetId: string, slot: KeySlot = "main"): string {
    return this.version() === 1 ? this.legacy.publicLine(targetId, slot) : this.vault.publicLine(targetId, slot);
  }

  /** Makes a key. It needs no unlock. Version 1 refuses with `needs-migration`. */
  async create(targetId: string, slot: KeySlot = "main"): Promise<{ publicLine: string; fingerprint: string }> {
    if (this.version() === 1) throw needMigration();
    return this.vault.create(targetId, slot);
  }

  async open(targetId: string, unlock: UnlockSecret, slot: KeySlot = "main"): Promise<UnlockedKey> {
    return this.version() === 1 ? this.legacy.open(targetId, unlock, slot) : this.vault.open(targetId, unlock, slot);
  }

  async removeKey(targetId: string, slot: KeySlot): Promise<void> {
    await (this.version() === 1 ? this.legacy.removeSlot(targetId, slot) : this.vault.removeKey(targetId, slot));
  }

  async remove(targetId: string): Promise<void> {
    await (this.version() === 1 ? this.legacy.remove(targetId) : this.vault.remove(targetId));
  }

  beginSlot(type: UnlockSlotType, name: string, lifetimeMs?: number): { id: string; salt: string } {
    return this.vault.beginSlot(type, name, lifetimeMs);
  }

  /** The type, name and salt of a slot that `beginSlot` gave out. Throws `KeyError` `no-slot` after 5 minutes. */
  pendingSlot(id: string): { type: UnlockSlotType; name: string; salt: string } {
    return this.vault.pendingSlot(id);
  }

  /** The first setup. It makes the vault, so a new hub never has `keys.json`. */
  async setup(input: { slot: NewSlot; recoveryPublicKey: string }): Promise<void> {
    if (this.legacy.isSetUp()) throw new KeyError("already-set-up", "SSH access is set up already");
    await this.vault.setup(input);
  }

  async addSlot(input: { slot: NewSlot; unlock: UnlockSecret }): Promise<UnlockSlotInfo> {
    if (this.version() === 1) throw needMigration();
    return this.vault.addSlot(input);
  }

  async removeSlot(id: string, unlock: UnlockSecret): Promise<void> {
    if (this.version() === 1) throw needMigration();
    this.changes++;
    await this.vault.removeSlot(id, unlock);
  }

  async rotate(unlock: UnlockSecret): Promise<void> {
    if (this.version() === 1) throw needMigration();
    this.changes++;
    await this.vault.rotate(unlock);
  }

  /** Checks an unlock and names its slot. */
  async check(unlock: UnlockSecret): Promise<UnlockSlotInfo> {
    if (this.version() === 1) throw needMigration();
    return this.vault.check(unlock);
  }

  /** A recovery with the code. On version 1 it is the migration with the code, so nothing waits for a re-wrap. */
  async recover(input: { code: string; slot: NewSlot }): Promise<UnlockSlotInfo> {
    this.changes++;
    if (this.version() === 2) return this.vault.recover(input);
    return this.migrate({ code: input.code }, input.slot);
  }

  /**
   * Moves `keys.json` to the vault: every key is opened with the proof, sealed to a new vault, and `vault.json` is
   * written. Only then is `keys.json` renamed. The seeds are zeroed in every path.
   */
  async migrate(proof: SeedProof, slot: NewSlot): Promise<UnlockSlotInfo> {
    if (this.version() === 2) throw new KeyError("already-set-up", "the keys are in the vault already");
    this.changes++;
    const recoveryPublicKey = this.legacy.recoveryPublicKey() ?? "";
    const seeds = await this.legacy.openSeeds(proof);

    try {
      await this.vault.importKeys({ slot, recoveryPublicKey, seeds });
    } finally {
      for (const entry of seeds.values()) entry.seed.fill(0);
    }

    await this.retireLegacy();
    const made = this.vault.slots().at(0);
    if (!made) throw new KeyError("not-set-up", "the vault has no slot");
    return made;
  }
}
