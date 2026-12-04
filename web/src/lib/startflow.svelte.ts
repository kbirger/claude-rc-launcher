import type { SettingsPatch, StartArgs } from "./features/instances";
import type { NewInitial, TrustPrompt } from "./features/new-instance";

// What startErrorAction decided about a failed start.
export type StartFailure = { kind: "trust"; prompt: TrustPrompt } | { kind: "error"; message: string };

// The settings of a start go along, so the trust start sends the same settings as the start that got the 428.
function settingsOf(startArgs: StartArgs): SettingsPatch {
  return {
    ...(startArgs.createSession !== undefined ? { createSession: startArgs.createSession } : {}),
    ...(startArgs.spawnMode !== undefined ? { spawnMode: startArgs.spawnMode } : {}),
  };
}

/**
 * The state around the host of a new instance, the New dialog and the error of the last start, and the moves between
 * those states. App holds one of these and only draws it. The mutation itself stays in App: it needs the query client.
 */
export class StartFlow {
  #selected = $state("");
  #showNew = $state(false);
  // Set when a start got a 428 "untrusted": the dialog opens again at that folder with the trust question. Each 428 sets
  // a new object, and an open dialog shows the new prompt without a remount.
  #newInitial = $state<NewInitial | undefined>();
  #startError = $state("");

  constructor(initialHost: string) {
    this.#selected = initialHost;
  }

  get selected() {
    return this.#selected;
  }

  get showNew() {
    return this.#showNew;
  }

  get newInitial() {
    return this.#newInitial;
  }

  get startError() {
    return this.#startError;
  }

  /** The user picked the host for a new instance. The dialog stays as it is (it restarts for the new host, see Shell). */
  pick(id: string) {
    this.#selected = id;
    this.#clearOutcome();
  }

  /** The host list says the selected host is gone. The dialog stays as it is. */
  fallback(id: string) {
    if (id === this.#selected) return;
    this.#selected = id;
    this.#clearOutcome();
  }

  openNew() {
    this.#newInitial = undefined;
    this.#showNew = true;
  }

  closeNew() {
    this.#showNew = false;
    this.#newInitial = undefined;
  }

  /** The dialog handed over a start: the dialog closes and the old outcome goes. The caller runs the mutation. */
  startNew() {
    this.#showNew = false;
    this.#clearOutcome();
  }

  /** A start on `host` failed. Say nothing once the user is on another host. */
  startFailed(host: string, failure: StartFailure, startArgs: StartArgs) {
    if (host !== this.#selected) return;

    if (failure.kind === "error") this.#startError = failure.message;
    else this.#askTrust(failure.prompt, startArgs);
  }

  #clearOutcome() {
    this.#newInitial = undefined;
    this.#startError = "";
  }

  #askTrust(prompt: TrustPrompt, startArgs: StartArgs) {
    // This prompt replaces the one in the open dialog: say that the displaced folder still needs trust.
    const displaced = this.#newInitial;
    if (this.#showNew && displaced && displaced.path !== startArgs.path)
      this.#startError = `Trust needed for ${displaced.path}`;
    const settings = settingsOf(startArgs);
    this.#newInitial = {
      path: startArgs.path,
      user: startArgs.user,
      name: startArgs.name,
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
      trust: prompt,
    };
    this.#showNew = true;
  }
}

export const createStartFlow = (initialHost: string) => new StartFlow(initialHost);
