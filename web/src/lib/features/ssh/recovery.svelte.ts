import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import type { NewSlot, UnlockMethod } from "./api";
import { beginRecoveryMutation } from "./mutations";
import { longEnough, TOO_SHORT } from "./passphrase";
import { UnlockError } from "./prf";
import {
  deviceName,
  existingPasskeySlot,
  passphraseSlot,
  startPasskeySlot,
  testPasskeySlot,
  type UntestedPasskey,
} from "./slots";

const WRONG_CODE = "The recovery code does not belong to this hub.";

type RecoveryOptions = { client: QueryClient; onclose: () => void };

const createBeginMutation = (client: QueryClient) =>
  createMutation(
    () => beginRecoveryMutation(client),
    () => client,
  );

/**
 * Recovery with the recovery code, after the owner lost every passkey and the passphrase. RecoveryFlow only draws
 * this. It must run inside a component or an $effect.root. The owner types the code and makes a new slot (a new
 * passkey or a passphrase). The hub opens the vault with the code, makes the new slot the only one and ends every
 * active grant. Every key opens with the new slot at once: nothing needs a re-lock. The recovery code and the
 * passphrase live in this model and nowhere else: not in a store, a cache, the address or a log. `wipe` clears both;
 * the sheet calls it when it closes or unmounts. Mount it fresh each time: it reads nothing from a refetch.
 */
export class RecoveryModel {
  readonly #opts: RecoveryOptions;
  readonly #begin: ReturnType<typeof createBeginMutation>;
  #step = $state<"code" | "done">("code");
  code = $state("");
  choice = $state<UnlockMethod>("prf");
  passphrase = $state("");
  again = $state("");
  // The id of the new passkey, once it gave a secret. A retry after a wrong code asks it again for a new slot.
  #credentialId = $state("");
  #offerPassphrase = $state(false);
  // A new passkey whose creation gave no secret. The owner tests it with a separate tap.
  #untested = $state<UntestedPasskey | undefined>();
  #note = $state("");
  #hint = $state(false);
  #busy = $state(false);
  #problem = $state("");
  /** True once the hub took the new slot. */
  readonly complete = $derived(this.#step === "done");

  constructor(opts: RecoveryOptions) {
    this.#opts = opts;
    this.#begin = createBeginMutation(opts.client);
  }

  get step() {
    return this.#step;
  }

  get offerPassphrase() {
    return this.#offerPassphrase;
  }

  /** The credential id of a new passkey that waits for its test tap, or "". */
  get untested() {
    return this.#untested?.credentialId ?? "";
  }

  get note() {
    return this.#note;
  }

  get hint() {
    return this.#hint;
  }

  get busy() {
    return this.#busy;
  }

  get problem() {
    return this.#problem;
  }

  wipe = () => {
    this.code = "";
    this.passphrase = "";
    this.again = "";
  };

  /** Clears the secrets and the mutation, then closes. */
  close = () => {
    this.wipe();
    this.#begin.reset();
    this.#opts.onclose();
  };

  /** A passkey that waits for its test is dropped when the owner changes the method, so Continue returns. */
  forgetPasskey = () => {
    this.#untested = undefined;
    this.#note = "";
    this.#hint = false;
    this.#problem = "";
  };

  /** The owner gives up on the passkey after it failed. */
  usePassphrase = () => {
    this.choice = "passphrase";
    this.#problem = "";
    this.#hint = false;
    this.#untested = undefined;
    this.#note = "";
    this.#offerPassphrase = false;
  };

  start = async () => {
    this.#problem = "";
    this.#offerPassphrase = false;
    this.#hint = false;
    const invalid = this.#startProblem();

    if (invalid) {
      this.#problem = invalid;
      return;
    }

    this.#busy = true;

    try {
      const slot = await this.#newSlot();
      if (slot) await this.#submit(slot);
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#begin.reset();
      this.#busy = false;
    }
  };

  testPasskey = async () => {
    this.#problem = "";
    this.#hint = false;
    this.#offerPassphrase = false;

    if (this.code.trim() === "") {
      this.#problem = "Type the recovery code.";
      return;
    }

    if (!this.#untested) return;
    this.#busy = true;

    try {
      const slot = await testPasskeySlot(this.#untested);
      this.#credentialId = this.#untested.credentialId;
      this.#untested = undefined;
      await this.#submit(slot);
    } catch (error) {
      this.#fail(error);
      this.#hint = error instanceof UnlockError;
    } finally {
      this.#begin.reset();
      this.#busy = false;
    }
  };

  // The first thing that is wrong with the form, as text, or an empty text when the form is fine.
  #startProblem(): string {
    if (this.code.trim() === "") return "Type the recovery code.";
    if (this.choice !== "passphrase") return "";
    if (this.passphrase === "") return "Type the new passphrase.";
    if (!longEnough(this.passphrase)) return TOO_SHORT;
    return this.passphrase !== this.again ? "The two passphrases do not match." : "";
  }

  // The new slot, or nothing when the flow must wait: the passkey cannot be used, or it needs a test tap.
  async #newSlot(): Promise<NewSlot | undefined> {
    if (this.choice === "passphrase") return passphraseSlot("Passphrase", this.passphrase);
    if (this.#credentialId !== "") return existingPasskeySlot(this.#credentialId, deviceName());
    // The passkey must support PRF, or every later unlock would fail.
    const started = await startPasskeySlot(deviceName());

    if (started.kind === "no-prf") {
      this.#problem = "This passkey does not support the PRF extension, so it cannot unlock SSH keys.";
      this.#offerPassphrase = true;
      return undefined;
    }

    if (started.kind === "untested") {
      // Enabled, but no secret came back at creation. The test needs a new tap, so it waits for a button.
      this.#note = "Passkey created.";
      this.#untested = started.pending;
      return undefined;
    }

    this.#note = "Passkey created. It returns a PRF secret.";
    this.#credentialId = started.slot.credentialId ?? "";
    return started.slot;
  }

  #fail(error: unknown) {
    if (error instanceof ApiError && error.status === 403) this.#problem = WRONG_CODE;
    else if (error instanceof UnlockError) {
      this.#problem = error.message;
      this.#offerPassphrase = this.choice === "prf";
    } else this.#problem = error instanceof Error ? error.message : "The recovery failed.";
  }

  async #submit(slot: NewSlot) {
    await this.#begin.mutateAsync({ code: this.code.trim(), ...slot });
    this.wipe();
    this.#step = "done";
  }
}

export const createRecoveryModel = (opts: RecoveryOptions) => new RecoveryModel(opts);
