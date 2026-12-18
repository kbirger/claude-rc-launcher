import { generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { keyFingerprint, publicKeyBlob, publicKeyLine } from "../agentproto";
import { CommittedState, isRecord } from "../CommittedState";
import { KeyError } from "./KeyError";
import type { UnlockSecret } from "./SshKeyStore";
import { checkTarget, isStoreKey, slotComment, slotKey } from "./storekeys";
import type { KeySlot } from "./storekeys";
import { unlockedKey } from "./unlockedKey";
import type { UnlockedKey } from "./unlockedKey";
import {
  deriveWrapKey,
  newX25519Pair,
  openWithRecovery,
  openWithX25519,
  recoveryPublicKeyOf,
  seal,
  sealToRecovery,
  sealToX25519,
  unseal,
  VAULT_INFO,
  WrapError,
} from "./wrap";
import type { Sealed } from "./wrap";

// The vault store of SSH delegation (`<state_dir>/ssh/vault.json`, mode 600). The hub has one X25519 vault key pair.
// Each target key (main and provisioner) is sealed to the vault public key, so a new key needs no unlock. Each unlock
// slot (a passkey with PRF, the one passphrase, or a phone app's device secret) holds its own copy of the vault private key, sealed under the wrap
// key of the slot's secret and the slot's own salt. The recovery code opens one more copy. The open vault private key
// lives only inside one call and is zeroed before the call returns. The design is in
// `docs/superpowers/specs/2026-12-12-multiple-ssh-unlocks-design.md`.
// A file of another version is an empty store. The old `keys.json` has version 1 and another file name, so an old
// binary never reads or writes this file.

const VERSION = 2;
const MAX_KEYS = 400;
const MAX_SLOTS = 10;
const SALT_LEN = 16;
const PENDING_MS = 5 * 60_000;
const MAX_NAME = 40;
const RECOVERY_AAD = "vault";

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const unb64 = (text: string): Buffer => Buffer.from(text, "base64url");
const slotAad = (id: string): string => `vault:${id}`;

/** `device` is a phone app that holds a random 32 byte secret in its key store. */
export type UnlockSlotType = "prf" | "passphrase" | "device";

/** The length of the secret of a `device` slot. */
export const DEVICE_SECRET_LEN = 32;

/** One unlock slot of the file. */
export interface UnlockSlot {
  id: string;
  type: UnlockSlotType;
  name: string;
  credentialId?: string;
  salt: string;
  /** The vault private key, sealed under the wrap key of the slot. */
  wrapped: Sealed;
  addedAt: string;
  lastUsedAt?: string;
}

/** A slot as the status shows it: no salt and no sealed value. */
export type UnlockSlotInfo = Pick<UnlockSlot, "id" | "type" | "name" | "credentialId" | "addedAt" | "lastUsedAt">;

/** What a client needs to make an unlock: the salt of each slot. */
export type UnlockSlotSalt = Pick<UnlockSlot, "id" | "type" | "credentialId" | "salt">;

/** A slot that `beginSlot` gave out and that a finishing step (add, setup, recovery, migration) turns into a slot. */
export interface NewSlot {
  id: string;
  secret: Uint8Array;
  credentialId?: string;
}

/**
 * A slot of a type that this release does not know, such as one that a later release wrote. It is never opened. It is
 * written back as it was read, so that a downgrade keeps it, and it counts toward the slot limit.
 */
type OtherSlot = Record<string, unknown> & { id: string };

/** An unknown slot as the status shows it. */
export interface OtherSlotInfo {
  id: string;
  name: string;
}

interface PendingSlot {
  type: UnlockSlotType;
  name: string;
  salt: string;
  expiresAt: number;
}

interface VaultKeyRecord {
  /** Raw public key, base64url. */
  publicKey: string;
  /** The seed, sealed to the vault public key with the store key as `aad`. */
  sealed: string;
}

interface State {
  vaultPublicKey?: string;
  /** The vault private key, sealed to the recovery public key. */
  vaultRecovery?: string;
  recoveryPublicKey?: string;
  slots: UnlockSlot[];
  /** The slots of unknown types, written back unchanged after the known ones. */
  others: OtherSlot[];
  keys: Map<string, VaultKeyRecord>;
}

/** An open vault inside one call: the private key, the slot that opened it, and that slot's wrap key. */
interface OpenVault {
  privateKey: Uint8Array;
  slot: UnlockSlot;
  wrapKey: Uint8Array;
}

function emptyState(): State {
  return { slots: [], others: [], keys: new Map() };
}

function isSealed(value: unknown): value is Sealed {
  return isRecord(value) && typeof value.iv === "string" && typeof value.ct === "string";
}

function hasSlotFields(value: Record<string, unknown>): boolean {
  const { id, type, name, salt, wrapped, addedAt } = value;
  const typed =
    type === "passphrase" || type === "device" || (type === "prf" && typeof value.credentialId === "string");
  return typed && [id, name, salt, addedAt].every((field) => typeof field === "string") && isSealed(wrapped);
}

function readSlot(value: unknown): UnlockSlot | undefined {
  if (!isRecord(value) || !hasSlotFields(value)) return undefined;
  const slot = value as unknown as UnlockSlot;
  const { lastUsedAt } = value;

  return {
    id: slot.id,
    type: slot.type,
    name: slot.name,
    ...(slot.type === "prf" ? { credentialId: slot.credentialId } : {}),
    salt: slot.salt,
    wrapped: slot.wrapped,
    addedAt: slot.addedAt,
    ...(typeof lastUsedAt === "string" ? { lastUsedAt } : {}),
  };
}

const KNOWN_TYPES: readonly unknown[] = ["prf", "passphrase", "device"] satisfies UnlockSlotType[];

/** A slot whose type is text that this release does not know. A damaged slot of a known type is dropped instead. */
function readOther(value: unknown): OtherSlot | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.type !== "string") return undefined;
  return KNOWN_TYPES.includes(value.type) ? undefined : (value as OtherSlot);
}

function readKeys(raw: unknown): Map<string, VaultKeyRecord> {
  const keys = new Map<string, VaultKeyRecord>();
  if (!isRecord(raw)) return keys;

  for (const [id, entry] of Object.entries(raw)) {
    if (!isStoreKey(id) || !isRecord(entry)) continue;
    const { publicKey, sealed } = entry;
    if (typeof publicKey === "string" && typeof sealed === "string") keys.set(id, { publicKey, sealed });
  }

  return keys;
}

function parse(parsed: Record<string, unknown>): State {
  const { vaultPublicKey, vaultRecovery, recoveryPublicKey } = parsed;
  const raw: unknown[] = Array.isArray(parsed.slots) ? parsed.slots : [];
  const slots = raw.map(readSlot).filter((slot) => slot !== undefined);
  const others = raw.map(readOther).filter((slot) => slot !== undefined);
  // A vault whose slots are all of unknown types is still set up, so that `setup` never overwrites its keys.
  const ready =
    typeof vaultPublicKey === "string" &&
    typeof vaultRecovery === "string" &&
    typeof recoveryPublicKey === "string" &&
    slots.length + others.length > 0;
  if (!ready) return emptyState();
  return { vaultPublicKey, vaultRecovery, recoveryPublicKey, slots, others, keys: readKeys(parsed.keys) };
}

/** The passkey slot of the credential. An old client sends no credential id: with one passkey slot, that slot is meant. */
function findPasskey(slots: UnlockSlot[], credentialId: string | undefined): UnlockSlot | undefined {
  const passkeys = slots.filter((slot) => slot.type === "prf");
  if (credentialId === undefined && passkeys.length === 1) return passkeys[0];
  return passkeys.find((slot) => slot.credentialId === credentialId);
}

/** The slot that an unlock names: the passphrase slot, the device slot of the id, or the passkey slot of the credential. */
function findSlot(slots: UnlockSlot[], unlock: UnlockSecret): UnlockSlot {
  const found =
    unlock.method === "passphrase"
      ? slots.find((slot) => slot.type === "passphrase")
      : unlock.method === "device"
        ? slots.find((slot) => slot.type === "device" && slot.id === unlock.slotId)
        : findPasskey(slots, unlock.credentialId);
  if (!found) throw new KeyError("no-slot", "no unlock slot matches this unlock");
  return found;
}

/** A passkey needs its credential id, the other types have none, and a device secret has exactly 32 bytes. */
function checkSlotInput(type: UnlockSlotType, input: NewSlot): void {
  if (type === "prf" && !input.credentialId) throw new KeyError("slot-refused", "a passkey needs a credential id");
  if (type !== "prf" && input.credentialId !== undefined)
    throw new KeyError("slot-refused", "only a passkey has a credential id");
  if (type === "device" && input.secret.length !== DEVICE_SECRET_LEN)
    throw new KeyError("slot-refused", "a device secret has 32 bytes");
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME)
    throw new KeyError("slot-refused", "the slot name is not valid");
  return trimmed;
}

/** A sealed copy of the vault private key for a slot, checked by opening it again. */
function wrapVault(privateKey: Uint8Array, wrapKey: Uint8Array, id: string): Sealed {
  const wrapped = seal(wrapKey, privateKey, slotAad(id));
  const back = unseal(wrapKey, wrapped, slotAad(id));
  const same = back.length === privateKey.length && timingSafeEqual(back, privateKey);
  back.fill(0);
  if (!same) throw new KeyError("slot-refused", "the new slot does not open the vault");
  return wrapped;
}

function openSlot(wrapKey: Uint8Array, slot: UnlockSlot): Uint8Array {
  try {
    return unseal(wrapKey, slot.wrapped, slotAad(slot.id));
  } catch (error) {
    if (error instanceof WrapError) throw new KeyError("wrong-unlock", "the unlock does not open the vault");
    throw error;
  }
}

/** Refuses to remove the last passkey or passphrase slot while others (such as phone apps) are left. */
function needBrowserWay(slots: UnlockSlot[], removed: string): void {
  const browser = slots.filter((slot) => slot.type !== "device");
  if (browser.length === 1 && browser[0]?.id === removed)
    throw new KeyError("last-slot", "the last passkey or passphrase cannot be removed");
}

/** At most 10 slots (unknown ones included), one passphrase, and each passkey once. */
function checkLimits(slots: UnlockSlot[], added: UnlockSlot, others = 0): void {
  if (slots.length + others >= MAX_SLOTS) throw new KeyError("slot-refused", "too many unlock slots");
  if (added.type === "passphrase" && slots.some((slot) => slot.type === "passphrase"))
    throw new KeyError("slot-refused", "there is a passphrase slot already");
  if (added.credentialId !== undefined && slots.some((slot) => slot.credentialId === added.credentialId))
    throw new KeyError("slot-refused", "this passkey has a slot already");
}

function sealRecovery(recoveryPublicKey: string, privateKey: Uint8Array): string {
  try {
    return sealToRecovery(recoveryPublicKey, privateKey, RECOVERY_AAD);
  } catch {
    throw new KeyError("bad-recovery-key", "recovery public key is not valid");
  }
}

/** The seed of a target key. A value that the vault does not open (moved or damaged) is `wrong-unlock`, as in `keys.json`. */
function openKey(privateKey: Uint8Array, sealed: string, id: string): Uint8Array {
  try {
    return openWithX25519(privateKey, sealed, id, VAULT_INFO);
  } catch (error) {
    if (error instanceof WrapError) throw new KeyError("wrong-unlock", "the vault does not open this key");
    throw error;
  }
}

export class SshVaultStore {
  private readonly store: CommittedState<State>;
  private readonly pending = new Map<string, PendingSlot>();

  /** Without `file` the store lives in memory only. `now` is for tests. */
  constructor(
    file?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new CommittedState<State>({
      file,
      version: VERSION,
      what: "vault file",
      empty: emptyState,
      parse,
      copy: (state) => ({ ...state, slots: [...state.slots], others: [...state.others], keys: new Map(state.keys) }),
      fields: (state) => ({
        vaultPublicKey: state.vaultPublicKey,
        vaultRecovery: state.vaultRecovery,
        recoveryPublicKey: state.recoveryPublicKey,
        slots: [...state.slots, ...state.others],
        keys: Object.fromEntries(state.keys),
      }),
    });
  }

  private get state(): State {
    return this.store.current();
  }

  isSetUp(): boolean {
    return this.state.vaultPublicKey !== undefined;
  }

  /** The slots, without salts and sealed values. */
  slots(): UnlockSlotInfo[] {
    return this.state.slots.map(({ id, type, name, credentialId, addedAt, lastUsedAt }) => ({
      id,
      type,
      name,
      ...(credentialId === undefined ? {} : { credentialId }),
      addedAt,
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    }));
  }

  /** The slots of types that this release does not know. They never open the vault. */
  otherSlots(): OtherSlotInfo[] {
    return this.state.others.map((slot) => ({ id: slot.id, name: typeof slot.name === "string" ? slot.name : "" }));
  }

  /** The salt of each slot, for a client that makes an unlock. */
  unlockInfo(): UnlockSlotSalt[] {
    return this.state.slots.map(({ id, type, credentialId, salt }) => ({
      id,
      type,
      ...(credentialId === undefined ? {} : { credentialId }),
      salt,
    }));
  }

  hasKey(targetId: string, slot: KeySlot = "main"): boolean {
    return this.state.keys.has(slotKey(targetId, slot));
  }

  /**
   * Gives out the id and the salt of a new slot. The slot is kept in memory for 5 minutes (or `lifetimeMs`), until a
   * finishing step (`addSlot`, `setup`, `recover` or a migration) uses it. It works before the setup too.
   */
  beginSlot(type: UnlockSlotType, name: string, lifetimeMs = PENDING_MS): { id: string; salt: string } {
    this.dropExpired();
    const id = `s${randomBytes(6).toString("base64url")}`;
    const salt = b64(randomBytes(SALT_LEN));
    this.pending.set(id, { type, name: checkName(name), salt, expiresAt: this.now() + lifetimeMs });
    return { id, salt };
  }

  /**
   * Makes the vault with its first slot. The recovery public key is tried once, so that a bad one is refused here.
   * Refused when the store is set up already.
   */
  async setup(input: { slot: NewSlot; recoveryPublicKey: string }): Promise<void> {
    if (this.isSetUp()) throw new KeyError("already-set-up", "SSH access is set up already");
    const vault = newX25519Pair();

    try {
      const vaultRecovery = sealRecovery(input.recoveryPublicKey, vault.privateKey);
      const slot = await this.makeSlot(input.slot, vault.privateKey, []);
      await this.mutate((draft) => {
        if (draft.vaultPublicKey) throw new KeyError("already-set-up", "SSH access is set up already");
        draft.vaultPublicKey = vault.publicKey;
        draft.vaultRecovery = vaultRecovery;
        draft.recoveryPublicKey = input.recoveryPublicKey;
        draft.slots = [slot];
      });
      this.pending.delete(input.slot.id);
    } finally {
      vault.privateKey.fill(0);
    }
  }

  /** Makes the key of a target, sealed to the vault. It needs no unlock. Returns the line for authorized_keys. */
  async create(targetId: string, slot: KeySlot = "main"): Promise<{ publicLine: string; fingerprint: string }> {
    checkTarget(targetId);
    const vaultPublicKey = this.needVault();
    const id = slotKey(targetId, slot);
    const { privateKey } = generateKeyPairSync("ed25519");
    const jwk = privateKey.export({ format: "jwk" });
    const seed = unb64(jwk.d ?? "");
    const raw = unb64(jwk.x ?? "");

    try {
      const record = { publicKey: b64(raw), sealed: sealToX25519(vaultPublicKey, seed, id, VAULT_INFO) };
      await this.mutate((draft) => {
        if (draft.keys.has(id)) throw new Error("the target has a key already");
        if (draft.keys.size >= MAX_KEYS) throw new Error("too many keys");
        draft.keys.set(id, record);
      });
      return {
        publicLine: publicKeyLine(raw, slotComment(targetId, slot)),
        fingerprint: keyFingerprint(publicKeyBlob(raw)),
      };
    } finally {
      seed.fill(0);
    }
  }

  /** The line for authorized_keys (without options) of the key of a target. Throws `KeyError` `no-key`. */
  publicLine(targetId: string, slot: KeySlot = "main"): string {
    return publicKeyLine(unb64(this.record(targetId, slot).publicKey), slotComment(targetId, slot));
  }

  /** Opens the vault with the unlock, and with it the key of the target. Throws `KeyError` `wrong-unlock`, `no-slot` or `no-key`. */
  async open(targetId: string, unlock: UnlockSecret, slot: KeySlot = "main"): Promise<UnlockedKey> {
    const record = this.record(targetId, slot);
    const id = slotKey(targetId, slot);
    const seed = await this.withVault(unlock, (vault) => openKey(vault.privateKey, record.sealed, id));
    return unlockedKey(seed, unb64(record.publicKey));
  }

  /** Checks that an unlock opens the vault, and marks its slot as used. */
  async check(unlock: UnlockSecret): Promise<UnlockSlotInfo> {
    const used = await this.withVault(unlock, (vault) => vault.slot.id);
    return this.slotInfo(used);
  }

  /** Adds a slot that `beginSlot` gave out. An existing slot unlocks. The new slot must open the vault. */
  async addSlot(input: { slot: NewSlot; unlock: UnlockSecret }): Promise<UnlockSlotInfo> {
    const made = await this.withVault(input.unlock, (vault) =>
      this.makeSlot(input.slot, vault.privateKey, this.state.slots, this.state.others.length),
    );
    await this.mutate((draft) => {
      checkLimits(draft.slots, made, draft.others.length);
      draft.slots = [...draft.slots, made];
    });
    this.pending.delete(input.slot.id);
    return this.slotInfo(made.id);
  }

  /**
   * Removes a slot, of a known type or not. The unlock must come from another slot. The last slot stays, and so does
   * the last passkey or passphrase, so that the browser always keeps a way in.
   */
  async removeSlot(id: string, unlock: UnlockSecret): Promise<void> {
    const all = [...this.state.slots, ...this.state.others];
    if (!all.some((slot) => slot.id === id)) throw new KeyError("no-slot", "no such unlock slot");
    if (all.length === 1) throw new KeyError("last-slot", "the last unlock slot cannot be removed");
    needBrowserWay(this.state.slots, id);
    const used = await this.withVault(unlock, (vault) => vault.slot.id);
    if (used === id) throw new KeyError("wrong-unlock", "unlock with another slot to remove this one");

    await this.mutate((draft) => {
      if (draft.slots.length + draft.others.length === 1)
        throw new KeyError("last-slot", "the last unlock slot cannot be removed");
      needBrowserWay(draft.slots, id);
      draft.slots = draft.slots.filter((slot) => slot.id !== id);
      draft.others = draft.others.filter((slot) => slot.id !== id);
    });
  }

  /**
   * Makes a new vault key. Every target key is sealed to the new vault. The slot that unlocked and the recovery code
   * get copies of the new vault key. Every other slot is removed, because its secret is not here. That includes the
   * slots of unknown types.
   */
  async rotate(unlock: UnlockSecret): Promise<void> {
    await this.withVault(unlock, async (vault) => {
      const next = newX25519Pair();

      try {
        const keys = this.resealAll(vault.privateKey, next.publicKey);
        const kept = { ...vault.slot, wrapped: wrapVault(next.privateKey, vault.wrapKey, vault.slot.id) };
        const vaultRecovery = sealRecovery(this.state.recoveryPublicKey ?? "", next.privateKey);
        await this.mutate((draft) => {
          draft.vaultPublicKey = next.publicKey;
          draft.vaultRecovery = vaultRecovery;
          draft.slots = [kept];
          draft.others = [];
          draft.keys = keys;
        });
      } finally {
        next.privateKey.fill(0);
      }
    });
  }

  /**
   * Opens the vault with the recovery code and makes the new slot the only one. Throws `KeyError`
   * `wrong-recovery-code` for a code of another hub.
   */
  async recover(input: { code: string; slot: NewSlot }): Promise<UnlockSlotInfo> {
    const privateKey = this.openRecovery(input.code);

    try {
      const made = await this.makeSlot(input.slot, privateKey, []);
      await this.mutate((draft) => {
        draft.slots = [made];
        draft.others = [];
      });
      this.pending.delete(input.slot.id);
      return this.slotInfo(made.id);
    } finally {
      privateKey.fill(0);
    }
  }

  /** True when the code belongs to this hub: its public key equals the stored one. */
  ownsCode(code: string): boolean {
    try {
      const given = unb64(recoveryPublicKeyOf(code));
      const stored = unb64(this.state.recoveryPublicKey ?? "");
      return given.length === stored.length && timingSafeEqual(given, stored);
    } catch (error) {
      if (error instanceof WrapError) return false;
      throw error;
    }
  }

  /** Deletes the provisioner key of a target. The main key goes with `remove`. */
  async removeKey(targetId: string, slot: KeySlot): Promise<void> {
    if (slot !== "provisioner") throw new Error("only the provisioner key can be removed alone");
    checkTarget(targetId);
    await this.mutate((draft) => {
      draft.keys.delete(slotKey(targetId, slot));
    });
  }

  /** Deletes both keys of a target. */
  async remove(targetId: string): Promise<void> {
    await this.mutate((draft) => {
      draft.keys.delete(slotKey(targetId, "main"));
      draft.keys.delete(slotKey(targetId, "provisioner"));
    });
  }

  /**
   * Writes a whole vault in one step, for the migration from `keys.json`: a new vault, its first slot and every seed
   * sealed to it. The seeds stay the caller's, and the caller zeroes them.
   */
  async importKeys(input: {
    slot: NewSlot;
    recoveryPublicKey: string;
    seeds: Map<string, { seed: Uint8Array; publicKey: string }>;
  }): Promise<void> {
    if (this.isSetUp()) throw new KeyError("already-set-up", "SSH access is set up already");
    const vault = newX25519Pair();

    try {
      const keys = new Map<string, VaultKeyRecord>();
      for (const [id, entry] of input.seeds)
        keys.set(id, { publicKey: entry.publicKey, sealed: sealToX25519(vault.publicKey, entry.seed, id, VAULT_INFO) });
      const slot = await this.makeSlot(input.slot, vault.privateKey, []);
      const vaultRecovery = sealRecovery(input.recoveryPublicKey, vault.privateKey);
      await this.mutate((draft) => {
        Object.assign(draft, { vaultPublicKey: vault.publicKey, vaultRecovery, slots: [slot], keys });
        draft.recoveryPublicKey = input.recoveryPublicKey;
      });
      this.pending.delete(input.slot.id);
    } finally {
      vault.privateKey.fill(0);
    }
  }

  /** The pending slot of an id that `beginSlot` gave out. */
  pendingSlot(id: string): { type: UnlockSlotType; name: string; salt: string } {
    this.dropExpired();
    const found = this.pending.get(id);
    if (!found) throw new KeyError("slot-refused", "the new slot expired or is not known");
    return { type: found.type, name: found.name, salt: found.salt };
  }

  /** Runs `use` with the open vault. The vault private key and the wrap key are zeroed after it, also on a throw. */
  private async withVault<T>(unlock: UnlockSecret, use: (vault: OpenVault) => T | Promise<T>): Promise<T> {
    this.needVault();
    const slot = findSlot(this.state.slots, unlock);
    if (slot.type !== unlock.method) throw new KeyError("wrong-unlock", "the unlock method does not fit the slot");
    const wrapKey = await deriveWrapKey(slot.type, unlock.secret, unb64(slot.salt));
    let privateKey: Uint8Array | undefined;

    try {
      privateKey = openSlot(wrapKey, slot);
      const result = await use({ privateKey, slot, wrapKey });
      await this.markUsed(slot.id);
      return result;
    } finally {
      privateKey?.fill(0);
      wrapKey.fill(0);
    }
  }

  /** Sets the last use of a slot. A failed write does not fail the unlock. */
  private async markUsed(id: string): Promise<void> {
    const at = new Date(this.now()).toISOString();

    await this.mutate((draft) => {
      draft.slots = draft.slots.map((slot) => (slot.id === id ? { ...slot, lastUsedAt: at } : slot));
    }).catch(() => undefined);
  }

  /** A slot of a pending id, with a copy of the vault private key sealed under the slot's secret. */
  private async makeSlot(input: NewSlot, privateKey: Uint8Array, slots: UnlockSlot[], others = 0): Promise<UnlockSlot> {
    const pending = this.pendingSlot(input.id);
    checkSlotInput(pending.type, input);
    const wrapKey = await deriveWrapKey(pending.type, input.secret, unb64(pending.salt));

    try {
      const slot: UnlockSlot = {
        id: input.id,
        type: pending.type,
        name: pending.name,
        ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
        salt: pending.salt,
        wrapped: wrapVault(privateKey, wrapKey, input.id),
        addedAt: new Date(this.now()).toISOString(),
      };
      checkLimits(slots, slot, others);
      return slot;
    } finally {
      wrapKey.fill(0);
    }
  }

  /** Every key sealed to a new vault public key. Each seed is zeroed after its seal. */
  private resealAll(privateKey: Uint8Array, nextPublicKey: string): Map<string, VaultKeyRecord> {
    const keys = new Map<string, VaultKeyRecord>();

    for (const [id, record] of this.state.keys) {
      const seed = openWithX25519(privateKey, record.sealed, id, VAULT_INFO);

      try {
        keys.set(id, { publicKey: record.publicKey, sealed: sealToX25519(nextPublicKey, seed, id, VAULT_INFO) });
      } finally {
        seed.fill(0);
      }
    }

    return keys;
  }

  private openRecovery(code: string): Uint8Array {
    this.needVault();
    if (!this.ownsCode(code)) throw new KeyError("wrong-recovery-code", "the recovery code is not the one of this hub");

    try {
      return openWithRecovery(code, this.state.vaultRecovery ?? "", RECOVERY_AAD);
    } catch (error) {
      if (error instanceof WrapError)
        throw new KeyError("wrong-recovery-code", "the recovery code does not open the vault");
      throw error;
    }
  }

  private slotInfo(id: string): UnlockSlotInfo {
    const found = this.slots().find((slot) => slot.id === id);
    if (!found) throw new KeyError("no-slot", "no such unlock slot");
    return found;
  }

  private dropExpired(): void {
    const now = this.now();
    for (const [id, slot] of this.pending) if (slot.expiresAt <= now) this.pending.delete(id);
  }

  private needVault(): string {
    const key = this.state.vaultPublicKey;
    if (!key) throw new KeyError("not-set-up", "SSH access is not set up");
    return key;
  }

  private record(targetId: string, slot: KeySlot): VaultKeyRecord {
    const record = this.state.keys.get(slotKey(targetId, slot));
    if (!record) throw new KeyError("no-key", "no key for this target");
    return record;
  }

  private mutate<T>(change: (draft: State) => T): Promise<T> {
    return this.store.mutate(change);
  }
}
