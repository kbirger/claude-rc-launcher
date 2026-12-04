import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { getSalt, type SshStatus, type TargetDetail, type Unlock } from "./api";
import { createProvisionerKeyMutation } from "./mutations";
import { targetQuery } from "./queries";
import { makeUnlock } from "./unlock";

// The text of the 409 of the hub for a second key.
const HAS_PROVISIONER_KEY_TEXT = "the target has a provisioner key already";

/** The reason that this target cannot have a provisioner key, in the words of the hub, with the way out. Empty when it can. */
export function provisionerRefusal(found: TargetDetail): string {
  if (found.managedHost !== undefined)
    return "A managed target has no provisioner key. The node keeps its own key file. You do not need to do anything here.";
  if (found.systemType === "windows")
    return "A Windows target has no provisioner key, because the script needs sh. Close this card. You do not need to do anything here.";
  if (found.keyFingerprint === undefined)
    return "This target has no key yet. Finish the setup of the target first, then run the command again.";
  return "";
}

/** A text that fits the status of a failed load of the target. */
export function provisionerLoadProblem(error: unknown, targetId: string): string {
  if (error instanceof ApiError && error.status === 403)
    return "Only an admin can make the provisioner key. Sign in as an admin, then open the link again.";
  if (error instanceof ApiError && error.status === 404)
    return `The hub has no target named ${targetId}. Check the link, or run the command again.`;
  return "The hub did not load the target. Open the link again.";
}

type ProvisionerKeyOptions = {
  client: QueryClient;
  targetId: string;
  /** The last status that loaded. A failed refetch keeps it. */
  status: () => SshStatus;
};

const createMakeMutation = (client: QueryClient) =>
  createMutation(
    () => createProvisionerKeyMutation(client),
    () => client,
  );
const createTargetLoad = (opts: ProvisionerKeyOptions) =>
  createQuery(
    () => targetQuery(opts.targetId),
    () => opts.client,
  );

/**
 * The state of the card of the link `/settings/ssh?target=<id>&provisioner=1`, which `claude-rc ssh target add --provisioner`
 * prints for an owner with a passkey. ProvisionerKey only draws this. It must run inside a component or an
 * $effect.root. It reads `targetId` once: mount a fresh card for each use. A secret (a passkey output, a passphrase)
 * lives in a local variable of one call, and the passphrase field is cleared when the call ends.
 */
export class ProvisionerKeyModel {
  readonly #opts: ProvisionerKeyOptions;
  readonly #make: ReturnType<typeof createMakeMutation>;
  readonly #loaded: ReturnType<typeof createTargetLoad>;
  passphrase = $state("");
  #busy = $state(false);
  #problem = $state("");
  #fingerprint = $state("");
  // True when the hub already held a provisioner key.
  #existing = $state(false);
  readonly refusal = $derived(this.#refusalText());
  readonly eligible = $derived(this.#isEligible());
  readonly loadProblem = $derived(this.#loadProblemText());
  readonly finished = $derived(this.#fingerprint !== "" || this.#existing);

  constructor(opts: ProvisionerKeyOptions) {
    this.#opts = opts;
    this.#make = createMakeMutation(opts.client);
    this.#loaded = createTargetLoad(opts);
  }

  get loading() {
    return this.#loaded.isPending;
  }

  /** True when the target did not load. `loadProblem` says why. */
  get failed() {
    return !!this.#loaded.error;
  }

  get existing() {
    return this.#existing;
  }

  get fingerprint() {
    return this.#fingerprint;
  }

  get busy() {
    return this.#busy;
  }

  get problem() {
    return this.#problem;
  }

  submit = async () => {
    if (this.#busy) return;
    this.#busy = true;
    this.#problem = "";

    try {
      const made = await this.#withUnlock((unlock) => this.#make.mutateAsync({ id: this.#opts.targetId, unlock }));
      this.#fingerprint = made.fingerprint;
    } catch (error) {
      this.#refused(error);
    } finally {
      this.#make.reset();
      this.#busy = false;
    }
  };

  // A second key is refused. The command that waits can use the key that exists, so this is not a dead end.
  #refused(error: unknown) {
    if (error instanceof ApiError && error.status === 409 && error.message === HAS_PROVISIONER_KEY_TEXT)
      this.#existing = true;
    else this.#problem = error instanceof Error ? error.message : "The hub did not make the key.";
  }

  async #withUnlock<T>(use: (unlock: Unlock) => Promise<T>): Promise<T> {
    const { targetId, status } = this.#opts;

    try {
      return await use(await makeUnlock(status(), this.passphrase, () => getSalt(targetId, "provisioner")));
    } finally {
      this.passphrase = "";
    }
  }

  #refusalText(): string {
    const data = this.#loaded.data;
    return data === undefined ? "" : provisionerRefusal(data);
  }

  #isEligible(): boolean {
    return this.#loaded.data !== undefined && this.refusal === "";
  }

  #loadProblemText(): string {
    return provisionerLoadProblem(this.#loaded.error, this.#opts.targetId);
  }
}

export const createProvisionerKeyModel = (opts: ProvisionerKeyOptions) => new ProvisionerKeyModel(opts);
