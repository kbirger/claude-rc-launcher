import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { getSalt, getStatus, type Unlock, type UnlockMethod } from "./api";
import { beginRecoveryMutation, rewrapTargetMutation } from "./mutations";
import { longEnough, TOO_SHORT } from "./passphrase";
import { registerPasskey, toBase64Url, unlockWithPasskey, UnlockError } from "./prf";

const SALT_BYTES = 32;
const WRONG_CODE = "The recovery code does not belong to this hub.";

/** One re-lock for each key: the main key of each target, and the provisioner key of a target that has one. */
export type RelockRow = { id: string; key: "main" | "provisioner" };
export const slotKey = (row: RelockRow) => `${row.key}:${row.id}`;

const randomSalt = () => toBase64Url(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));

type RecoveryOptions = { client: QueryClient; onclose: () => void };

const createBeginMutation = (client: QueryClient) =>
  createMutation(
    () => beginRecoveryMutation(client),
    () => client,
  );
const createRewrapMutation = (client: QueryClient) =>
  createMutation(
    () => rewrapTargetMutation(client),
    () => client,
  );

/**
 * Recovery with the recovery code, after the owner lost the passkey or the passphrase. RecoveryFlow only draws this.
 * It must run inside a component or an $effect.root. Step 1: the code and the new unlock method, then the hub switches
 * to it and ends every active grant. Step 2: one re-lock for each key. The recovery code and the passphrase live in
 * this model and nowhere else: not in a store, a cache, the address or a log. `wipe` clears both; the sheet calls it
 * when it closes or unmounts. Mount it fresh each time: it reads nothing from a refetch.
 */
export class RecoveryModel {
  readonly #opts: RecoveryOptions;
  readonly #begin: ReturnType<typeof createBeginMutation>;
  readonly #rewrap: ReturnType<typeof createRewrapMutation>;
  #step = $state<"code" | "relock">("code");
  code = $state("");
  choice = $state<UnlockMethod>("prf");
  passphrase = $state("");
  again = $state("");
  // The id of the new passkey, once it is registered and has a secret (at creation or from the test unlock). A retry
  // after a wrong code reuses it.
  #credentialId = $state("");
  #method = $state<UnlockMethod>("prf");
  #offerPassphrase = $state(false);
  // The id of a new passkey whose creation gave no secret. The owner tests it with a separate tap.
  #untested = $state("");
  #note = $state("");
  #hint = $state(false);
  #rows = $state<RelockRow[]>([]);
  #done = $state<string[]>([]);
  #provisionerKnown = $state(false);
  #listProblem = $state("");
  #busy = $state(false);
  #working = $state("");
  #problem = $state("");
  readonly #left = $derived(this.#rows.filter((row) => !this.#done.includes(slotKey(row))));
  /** True once every key is re-locked and the list of provisioner keys is known. */
  readonly complete = $derived(this.#step === "relock" && this.#left.length === 0 && this.#provisionerKnown);

  constructor(opts: RecoveryOptions) {
    this.#opts = opts;
    this.#begin = createBeginMutation(opts.client);
    this.#rewrap = createRewrapMutation(opts.client);
  }

  get step() {
    return this.#step;
  }

  get offerPassphrase() {
    return this.#offerPassphrase;
  }

  get untested() {
    return this.#untested;
  }

  get note() {
    return this.#note;
  }

  get hint() {
    return this.#hint;
  }

  get rows() {
    return this.#rows;
  }

  get listProblem() {
    return this.#listProblem;
  }

  get busy() {
    return this.#busy;
  }

  get working() {
    return this.#working;
  }

  get problem() {
    return this.#problem;
  }

  isDone = (row: RelockRow) => this.#done.includes(slotKey(row));

  wipe = () => {
    this.code = "";
    this.passphrase = "";
    this.again = "";
  };

  /** Clears the secrets and the mutations, then closes. */
  close = () => {
    this.wipe();
    this.#begin.reset();
    this.#rewrap.reset();
    this.#opts.onclose();
  };

  /** A passkey that waits for its test is dropped when the owner changes the method, so Continue returns. */
  forgetPasskey = () => {
    this.#untested = "";
    this.#note = "";
    this.#hint = false;
    this.#problem = "";
  };

  /** The owner gives up on the passkey after it failed. */
  usePassphrase = () => {
    this.choice = "passphrase";
    this.#problem = "";
    this.#hint = false;
    this.#untested = "";
    this.#note = "";
    this.#offerPassphrase = false;
  };

  retryList = async () => {
    this.#busy = true;
    await this.#loadProvisioner();
    this.#busy = false;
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
      if (this.choice === "prf" && this.#credentialId === "" && !(await this.#registerNewPasskey())) return;
      await this.#submit();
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

    this.#busy = true;

    try {
      await unlockWithPasskey(this.#untested, randomSalt());
      this.#credentialId = this.#untested;
      this.#untested = "";
      await this.#submit();
    } catch (error) {
      this.#fail(error);
      this.#hint = error instanceof UnlockError;
    } finally {
      this.#begin.reset();
      this.#busy = false;
    }
  };

  relock = async (row: RelockRow) => {
    const { id, key } = row;
    this.#problem = "";
    this.#busy = true;
    this.#working = slotKey(row);

    try {
      const unlock = await this.#relockUnlock(row);
      await this.#rewrap.mutateAsync({ id, code: this.code.trim(), unlock, ...(key === "provisioner" ? { key } : {}) });
      this.#done = [...this.#done, slotKey(row)];
    } catch (error) {
      this.#problem = this.#relockProblem(error);
    } finally {
      this.#rewrap.reset();
      this.#busy = false;
      this.#working = "";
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

  // Registers a passkey. Gives false when the flow must wait: the passkey cannot be used, or it needs a test tap.
  async #registerNewPasskey(): Promise<boolean> {
    // The passkey must support PRF, or every later unlock would fail.
    const registered = await registerPasskey({});

    if (!registered.prf) {
      this.#problem = "This passkey does not support the PRF extension, so it cannot unlock SSH keys.";
      this.#offerPassphrase = true;
      return false;
    }

    if (!registered.proved) {
      // Enabled, but no secret came back at creation. The test needs a new tap, so it waits for a button.
      this.#note = "Passkey created.";
      this.#untested = registered.credentialId;
      return false;
    }

    this.#note = "Passkey created. It returns a PRF secret.";
    this.#credentialId = registered.credentialId;
    return true;
  }

  #fail(error: unknown) {
    if (error instanceof ApiError && error.status === 403) this.#problem = WRONG_CODE;
    else if (error instanceof UnlockError) {
      this.#problem = error.message;
      this.#offerPassphrase = this.choice === "prf";
    } else this.#problem = error instanceof Error ? error.message : "The recovery failed.";
  }

  #relockProblem(error: unknown): string {
    if (error instanceof ApiError && error.status === 403 && error.message === "wrong recovery code") return WRONG_CODE;
    return error instanceof Error ? error.message : "The re-lock failed.";
  }

  async #relockUnlock(row: RelockRow): Promise<Unlock> {
    if (this.#method !== "prf") return this.#passphraseUnlock();
    const { salt } = await getSalt(row.id, row.key);
    return { method: "prf", secret: await unlockWithPasskey(this.#credentialId, salt) };
  }

  #passphraseUnlock(): Unlock {
    return { method: "passphrase", secret: toBase64Url(new TextEncoder().encode(this.passphrase)) };
  }

  // The provisioner keys that wait are in the status. Without that list the flow cannot say that it is complete.
  async #loadProvisioner() {
    try {
      const ids = (await getStatus()).pendingProvisionerRewrap ?? [];
      const known = this.#rows.filter((row) => row.key === "provisioner").map((row) => row.id);
      const added = ids.filter((id) => !known.includes(id)).map((id): RelockRow => ({ id, key: "provisioner" }));
      this.#rows = [...this.#rows, ...added];
      this.#provisionerKnown = true;
      this.#listProblem = "";
    } catch {
      this.#listProblem = "The hub did not give the list of provisioner keys. Tap Try again to read it.";
    }
  }

  // The hub switches to the new method. For a passkey, `credentialId` already holds a passkey with a secret.
  async #submit() {
    const answer = await this.#begin.mutateAsync({
      code: this.code.trim(),
      method: this.choice,
      ...(this.choice === "prf" ? { credentialId: this.#credentialId } : {}),
    });
    this.#method = this.choice;
    // The answer names the main keys. The provisioner keys that wait are in the status.
    this.#rows = answer.targets.map((id): RelockRow => ({ id, key: "main" }));
    this.#done = [];
    this.#provisionerKnown = false;
    await this.#loadProvisioner();
    this.#step = "relock";
  }
}

export const createRecoveryModel = (opts: RecoveryOptions) => new RecoveryModel(opts);
