import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import type { NewSlot, SshStatus, UnlockSlot } from "./api";
import { addSlotMutation, removeSlotMutation } from "./mutations";
import { UnlockError } from "./prf";
import { deviceName, passphraseSlot, startPasskeySlot, testPasskeySlot, type UntestedPasskey } from "./slots";
import { makeUnlock, noSalt, unlockWays } from "./unlock";

type UnlockMethodsOptions = { client: QueryClient; status: () => SshStatus };

/** What the card asks the owner now. */
export type UnlockMethodsStep =
  | { kind: "list" }
  | { kind: "test-passkey" }
  | { kind: "confirm-add"; name: string }
  | { kind: "new-passphrase" }
  | { kind: "confirm-remove"; slot: UnlockSlot };

const createAdd = (client: QueryClient) =>
  createMutation(
    () => addSlotMutation(client),
    () => client,
  );
const createRemove = (client: QueryClient) =>
  createMutation(
    () => removeSlotMutation(client),
    () => client,
  );

const message = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

/**
 * The unlock methods card: the slots of the vault, a new passkey, the passphrase, and the removal of a slot. Every
 * change needs an unlock with a slot that stays. A new passkey takes two taps on two buttons: one to make it, one to
 * confirm with a method that exists, because a browser can refuse a second passkey prompt in the same tap. The secret of
 * the new slot waits in this model between the two taps and is dropped by `cancel`. UnlockMethods only draws this. It
 * must run inside a component or an $effect.root.
 */
export class UnlockMethodsModel {
  readonly #opts: UnlockMethodsOptions;
  readonly #add: ReturnType<typeof createAdd>;
  readonly #remove: ReturnType<typeof createRemove>;
  #step = $state<UnlockMethodsStep>({ kind: "list" });
  #busy = $state(false);
  #problem = $state("");
  #notice = $state("");
  // The new passkey between its two taps.
  #ready: NewSlot | undefined;
  #untested: UntestedPasskey | undefined;
  /** The passphrase that unlocks a change, when the owner types it instead of a passkey tap. */
  passphrase = $state("");
  /** A new passphrase, typed twice. */
  newPassphrase = $state("");
  repeat = $state("");

  constructor(opts: UnlockMethodsOptions) {
    this.#opts = opts;
    this.#add = createAdd(opts.client);
    this.#remove = createRemove(opts.client);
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

  get notice() {
    return this.#notice;
  }

  get slots(): UnlockSlot[] {
    return this.#opts.status().slots ?? [];
  }

  /** True when the vault has no passphrase slot yet, so one can be added. */
  get canAddPassphrase(): boolean {
    return !this.slots.some((slot) => slot.type === "passphrase");
  }

  /** The unlock methods that stay for the confirmation of the step. */
  get confirmWays(): { passkey: boolean; passphrase: boolean } {
    const step = this.#step;
    return unlockWays(this.#opts.status(), step.kind === "confirm-remove" ? step.slot.id : undefined);
  }

  /** Back to the list. The secret of a new slot and every typed passphrase are dropped. */
  cancel = () => {
    this.#ready = undefined;
    this.#untested = undefined;
    this.#wipe();
    this.#problem = "";
    this.#step = { kind: "list" };
  };

  startPasskey = () =>
    this.#act("The passkey was not added.", async () => {
      const name = deviceName();
      const started = await startPasskeySlot(name);
      if (started.kind === "no-prf") throw new UnlockError("This passkey does not support the PRF extension.");

      if (started.kind === "untested") {
        this.#untested = started.pending;
        this.#step = { kind: "test-passkey" };
        return;
      }

      this.#ready = started.slot;
      this.#step = { kind: "confirm-add", name };
    });

  testPasskey = () =>
    this.#act("The passkey test failed.", async () => {
      if (!this.#untested) return;
      this.#ready = await testPasskeySlot(this.#untested);
      this.#untested = undefined;
      this.#step = { kind: "confirm-add", name: deviceName() };
    });

  confirmAdd = () =>
    this.#act("The passkey was not added.", async () => {
      const slot = this.#ready;
      if (!slot) return;
      const unlock = await makeUnlock(this.#opts.status(), this.passphrase, noSalt);
      await this.#add.mutateAsync({ ...slot, unlock });
      this.#ready = undefined;
      this.#done("The passkey is added. It opens every key.");
    });

  startPassphrase = () => {
    this.#problem = "";
    this.#step = { kind: "new-passphrase" };
  };

  /** A new passphrase slot, confirmed with a passkey tap: the vault has no other passphrase. */
  addPassphrase = () =>
    this.#act("The passphrase was not added.", async () => {
      if (this.newPassphrase !== this.repeat) throw new Error("The two passphrases differ.");
      const slot = await passphraseSlot("Passphrase", this.newPassphrase);
      const unlock = await makeUnlock(this.#opts.status(), "", noSalt);
      await this.#add.mutateAsync({ ...slot, unlock });
      this.#done("The passphrase is added.");
    });

  startRemove = (slot: UnlockSlot) => {
    this.#problem = "";
    this.#step = { kind: "confirm-remove", slot };
  };

  confirmRemove = () =>
    this.#act("The unlock method was not removed.", async () => {
      const step = this.#step;
      if (step.kind !== "confirm-remove") return;
      const unlock = await makeUnlock(this.#opts.status(), this.passphrase, noSalt, step.slot.id);
      await this.#remove.mutateAsync({ id: step.slot.id, unlock });
      this.#done(`${step.slot.name} is removed.`);
    });

  #done(notice: string) {
    this.#notice = notice;
    this.#step = { kind: "list" };
  }

  #wipe() {
    this.passphrase = "";
    this.newPassphrase = "";
    this.repeat = "";
  }

  async #act(fallback: string, call: () => Promise<void>) {
    this.#busy = true;
    this.#problem = "";
    this.#notice = "";

    try {
      await call();
    } catch (error) {
      this.#problem = message(error, fallback);
    } finally {
      this.#add.reset();
      this.#remove.reset();
      this.#wipe();
      this.#busy = false;
    }
  }
}

export const createUnlockMethodsModel = (opts: UnlockMethodsOptions) => new UnlockMethodsModel(opts);
