import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import type { NewSlot, UnlockMethod } from "./api";
import { setupMutation } from "./mutations";
import { UnlockError } from "./prf";
import { SSH_KEY } from "./queries";
import { deviceName, passphraseSlot, startPasskeySlot, testPasskeySlot, type UntestedPasskey } from "./slots";

const GROUP_LENGTH = 4;

const squash = (text: string) => text.replace(/[\s-]/g, "").toLowerCase();
/** True when `typed` is the first group of four characters of the code, without case, spaces or dashes. */
export const matchesFirstGroup = (typed: string, code: string) =>
  typed.trim() !== "" && squash(typed) === squash(code).slice(0, GROUP_LENGTH);

type SetupOptions = { client: QueryClient; onholding: (holding: boolean) => void };

const createSetupCall = (client: QueryClient) =>
  createMutation(
    () => setupMutation(),
    () => client,
  );

/**
 * The first-time setup of SSH access: choose the first unlock slot (a new passkey, or a passphrase that is typed twice),
 * then show the recovery code once.
 * SetupForm only draws this. It must run inside a component or an $effect.root. The code stays in this model and
 * nowhere else: not in a store, a cache, the address or a log. `onholding(true)` comes the moment the hub made the code,
 * and `onholding(false)` at Finish, so that a page can keep the form on screen when the status says the setup is done.
 */
export class SetupModel {
  readonly #opts: SetupOptions;
  readonly #setupCall: ReturnType<typeof createSetupCall>;
  choice = $state<UnlockMethod>("prf");
  #step = $state<"choose" | "code" | "done">("choose");
  #busy = $state(false);
  #problem = $state("");
  // Set when the passkey cannot be used: the form then offers the passphrase.
  #offerPassphrase = $state(false);
  // A new passkey whose creation gave no secret. The owner tests it with a separate tap, which gives the secret.
  #untested = $state<UntestedPasskey | undefined>();
  #note = $state("");
  #hint = $state(false);
  #recoveryCode = $state("");
  typed = $state("");
  /** The passphrase of a passphrase slot, typed twice. Both are cleared after each try. */
  passphrase = $state("");
  repeat = $state("");
  /** True when the owner typed back the first group of the code, so Finish can run. */
  readonly matches = $derived(matchesFirstGroup(this.typed, this.#recoveryCode));

  constructor(opts: SetupOptions) {
    this.#opts = opts;
    this.#setupCall = createSetupCall(opts.client);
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

  get recoveryCode() {
    return this.#recoveryCode;
  }

  /** A passkey that waits for its test is dropped when the owner changes the method, so Continue returns. */
  forgetPasskey = () => {
    this.#untested = undefined;
    this.#note = "";
    this.#hint = false;
    this.#problem = "";
  };

  begin = async (method: UnlockMethod) => {
    this.#busy = true;
    this.#problem = "";
    this.#offerPassphrase = false;
    this.#untested = undefined;
    this.#note = "";
    this.#hint = false;

    try {
      if (method === "passphrase") await this.#beginPassphrase();
      else await this.#beginPasskey();
    } catch (error) {
      this.#fail(error, method);
    } finally {
      this.#busy = false;
      this.passphrase = "";
      this.repeat = "";
    }
  };

  testPasskey = async () => {
    this.#busy = true;
    this.#problem = "";
    this.#hint = false;
    this.#offerPassphrase = false;

    try {
      if (!this.#untested) return;
      await this.#send(await testPasskeySlot(this.#untested));
      this.#untested = undefined;
    } catch (error) {
      this.#fail(error, "prf");
      this.#hint = error instanceof UnlockError;
    } finally {
      this.#busy = false;
    }
  };

  /** Drops the code, lets the page go on, and refetches the status. */
  finish = async () => {
    this.#recoveryCode = "";
    this.typed = "";
    this.#opts.onholding(false);
    this.#step = "done";
    await this.#opts.client.invalidateQueries({ queryKey: [...SSH_KEY, "status"] });
  };

  async #beginPassphrase() {
    if (this.passphrase !== this.repeat) throw new Error("The two passphrases differ.");
    await this.#send(await passphraseSlot("Passphrase", this.passphrase));
  }

  async #beginPasskey() {
    // The passkey must support PRF, or every later unlock would fail.
    const started = await startPasskeySlot(deviceName());

    if (started.kind === "no-prf") {
      this.#problem = "This passkey does not support the PRF extension, so it cannot unlock SSH keys.";
      this.#offerPassphrase = true;
      return;
    }

    if (started.kind === "untested") {
      // Enabled, but no secret came back at creation. The test needs a new tap, so it waits for a button.
      this.#note = "Passkey created.";
      this.#untested = started.pending;
      return;
    }

    this.#note = "Passkey created. It returns a PRF secret.";
    await this.#send(started.slot);
  }

  async #send(body: NewSlot) {
    const answer = await this.#setupCall.mutateAsync(body);
    this.#setupCall.reset();
    this.#recoveryCode = answer.recoveryCode;
    this.#opts.onholding(true);
    this.#step = "code";
  }

  #fail(error: unknown, method: UnlockMethod) {
    if (error instanceof UnlockError) {
      this.#problem = error.message;
      this.#offerPassphrase = method === "prf";
    } else this.#problem = error instanceof Error ? error.message : "The setup failed.";
  }
}

export const createSetupModel = (opts: SetupOptions) => new SetupModel(opts);
