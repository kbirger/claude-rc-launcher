import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { getUnlockInfo, type NewSlot, type SeedProof, type SshStatus } from "./api";
import { migrateVaultMutation } from "./mutations";
import { unlockWithPasskey } from "./prf";
import { deviceName, existingPasskeySlot, passphraseSlot } from "./slots";
import { passphraseUnlock } from "./unlock";

type MigrationOptions = { client: QueryClient; status: () => SshStatus };

/** How the owner proves the old keys: with the unlock method of the hub, or with the recovery code. */
export type MigrationProof = "unlock" | "code";

const createMigrate = (client: QueryClient) =>
  createMutation(
    () => migrateVaultMutation(client),
    () => client,
  );

const problemText = (error: unknown) => {
  if (error instanceof ApiError && error.status === 403 && error.message === "wrong recovery code")
    return "The recovery code does not belong to this hub.";
  return error instanceof Error ? error.message : "The move failed.";
};

/**
 * The move of the keys from `keys.json` to the vault. The hub opens every old key once, with the passphrase, the
 * recovery code, or one passkey tap for each key, and seals it to the vault. The first slot of the vault is the same
 * passkey (one more tap) or the passphrase, so the owner keeps the method that they know. The secrets live in this
 * model only until the move ends or the owner cancels. MigrationBanner only draws this. It must run inside a component
 * or an $effect.root.
 */
export class MigrationModel {
  readonly #opts: MigrationOptions;
  readonly #migrate: ReturnType<typeof createMigrate>;
  #step = $state<"intro" | "form" | "taps" | "last-tap" | "done">("intro");
  #busy = $state(false);
  #problem = $state("");
  #keys = $state<{ key: string; salt: string }[]>([]);
  #secrets: Record<string, string> = {};
  #tapped = $state(0);
  proof = $state<MigrationProof>("unlock");
  code = $state("");
  passphrase = $state("");
  /** A new passphrase for the vault. Empty keeps the old one, if it is long enough. */
  newPassphrase = $state("");

  constructor(opts: MigrationOptions) {
    this.#opts = opts;
    this.#migrate = createMigrate(opts.client);
  }

  get step() {
    return this.#step;
  }

  get busy() {
    return this.#busy;
  }

  get problem() {
    return this.#problem;
  }

  get method() {
    return this.#opts.status().method;
  }

  /** The keys tapped so far, and how many there are. */
  get taps() {
    return { done: this.#tapped, total: this.#keys.length };
  }

  open = () => {
    this.#problem = "";
    this.#step = "form";
  };

  cancel = () => {
    this.#wipe();
    this.#problem = "";
    this.#step = "intro";
  };

  /** The first step: a passphrase or the code moves at once; a passkey hub reads the keys to tap. */
  start = () =>
    this.#act(async () => {
      if (this.proof === "code") await this.#move({ code: this.code.trim() }, await this.#newSlot());
      else if (this.method === "passphrase")
        await this.#move({ passphrase: passphraseUnlock(this.passphrase).secret }, await this.#newSlot());
      else await this.#readKeys();
    });

  /** One tap for the next key of `keys.json`. */
  tap = () =>
    this.#act(async () => {
      const next = this.#keys[this.#tapped];
      const credentialId = this.#opts.status().credentialId;
      if (!next || !credentialId) return;
      this.#secrets[next.key] = await unlockWithPasskey(credentialId, next.salt);
      this.#tapped += 1;
      if (this.#tapped === this.#keys.length) this.#step = "last-tap";
    });

  /** The tap for the first slot of the vault, then the move. */
  finish = () =>
    this.#act(async () => {
      await this.#move({ secrets: { ...this.#secrets } }, await this.#newSlot());
    });

  // A passkey hub opens each old key with its own salt: one tap for each, on its own button.
  async #readKeys() {
    this.#keys = (await getUnlockInfo()).legacyKeys;
    this.#secrets = {};
    this.#tapped = 0;
    this.#step = this.#keys.length === 0 ? "last-tap" : "taps";
  }

  // The first slot of the vault: the passkey of the hub (one tap), or a passphrase.
  async #newSlot(): Promise<NewSlot> {
    const { method, credentialId } = this.#opts.status();
    if (method === "prf" && credentialId) return existingPasskeySlot(credentialId, deviceName());
    const text = this.newPassphrase !== "" ? this.newPassphrase : this.passphrase;
    if (text === "") throw new Error("Type a new passphrase for the vault.");
    return passphraseSlot("Passphrase", text);
  }

  async #move(proof: SeedProof, slot: NewSlot) {
    await this.#migrate.mutateAsync({ ...proof, ...slot });
    this.#wipe();
    this.#step = "done";
  }

  #wipe() {
    this.code = "";
    this.passphrase = "";
    this.newPassphrase = "";
    this.#secrets = {};
    this.#tapped = 0;
  }

  async #act(call: () => Promise<void>) {
    this.#busy = true;
    this.#problem = "";

    try {
      await call();
    } catch (error) {
      this.#problem = problemText(error);
    } finally {
      this.#migrate.reset();
      this.#busy = false;
    }
  }
}

export const createMigrationModel = (opts: MigrationOptions) => new MigrationModel(opts);
