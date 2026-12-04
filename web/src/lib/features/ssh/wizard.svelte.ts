import { untrack } from "svelte";
import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { hostsQuery } from "../hosts";
import {
  getSalt,
  type HostKeyLine,
  type NewTarget,
  type SshStatus,
  type Target,
  type TargetDetail,
  type Unlock,
} from "./api";
import {
  authorizeManagedMutation,
  createKeyMutation,
  createTargetMutation,
  pinHostKeyMutation,
  pinManagedMutation,
  scanHostKeyMutation,
  testTargetMutation,
} from "./mutations";
import { longEnough, TOO_SHORT } from "./passphrase";
import { provisionQuery, targetQuery } from "./queries";
import { makeUnlock } from "./unlock";

export type WizardStep = "form" | "key" | "hostkey" | "install" | "test" | "done";
export const WIZARD_STEPS: WizardStep[] = ["form", "key", "hostkey", "install", "test", "done"];
export const WIZARD_TITLES: Record<WizardStep, string> = {
  form: "Target",
  key: "Key",
  hostkey: "Host key",
  install: "Install",
  test: "Test",
  done: "Ready",
};

/** The first step that is not done for a target that exists. The hub refuses a second key, so a target with a key never gets the key step. */
export const firstStep = (detail: TargetDetail): WizardStep =>
  detail.state === "ready" ? "done" : !detail.keyFingerprint ? "key" : !detail.hostKey ? "hostkey" : "install";

type WizardOptions = {
  client: QueryClient;
  targetId: string | undefined;
  /** The last status that loaded. A failed refetch keeps it. */
  status: () => SshStatus;
};

const createHostsQuery = (client: QueryClient) =>
  createQuery(
    () => hostsQuery(),
    () => client,
  );

const createLoadedQuery = (opts: WizardOptions) =>
  createQuery(
    () => targetQuery(opts.targetId ?? "", opts.targetId !== undefined),
    () => opts.client,
  );

// One mutation for each call of the wizard to the hub.
const createCalls = (client: QueryClient) => ({
  create: createMutation(
    () => createTargetMutation(client),
    () => client,
  ),
  key: createMutation(
    () => createKeyMutation(client),
    () => client,
  ),
  test: createMutation(
    () => testTargetMutation(client),
    () => client,
  ),
  scan: createMutation(
    () => scanHostKeyMutation(),
    () => client,
  ),
  pin: createMutation(
    () => pinHostKeyMutation(client),
    () => client,
  ),
  pinFromNode: createMutation(
    () => pinManagedMutation(client),
    () => client,
  ),
  authorize: createMutation(
    () => authorizeManagedMutation(),
    () => client,
  ),
});

/**
 * The state and the steps of the wizard that adds a target and walks it through the key, the host key, the install and
 * the test. TargetWizard only draws this. It must run inside a component or an $effect.root, because it makes queries.
 * It reads `targetId` once: mount a fresh wizard for each use. With a `targetId` it loads that target and starts at the
 * first step that is not done.
 *
 * From then on the step moves forward on each successful call. A refetch of the target, the status or the list never
 * moves it: the scanned fingerprints, the install line and the typed text stay. A secret (a passphrase, a PRF output)
 * lives in a local variable of one call. Each call that needs an unlock makes a new one, and the passphrase field is
 * cleared when the call ends.
 */
export class TargetWizardModel {
  readonly #opts: WizardOptions;
  readonly #hosts: ReturnType<typeof createHostsQuery>;
  readonly #calls: ReturnType<typeof createCalls>;
  /** The read of the target of `targetId`. The sheet shows its error. */
  readonly loaded: ReturnType<typeof createLoadedQuery>;
  /** The install script, read when the install step has no line to show. */
  readonly script: ReturnType<typeof createScriptQuery>;
  // Turns true once, when the target of `targetId` first loads, and stays true over a refetch or a failed refetch. The
  // deriveds below read the data only through it, so a refetch never writes over a step, a target or notes that a
  // call has set.
  readonly #hasData = $derived(this.#targetLoaded());
  // `null` while the target of `targetId` loads.
  #step = $derived.by((): WizardStep | null => this.#firstStep());
  #target = $derived<Target | undefined>(this.#hasData ? this.#first() : undefined);
  #notes = $derived<string[]>(this.#hasData ? this.#first()!.notes : []);
  #installLine = $state("");
  #found = $state<HostKeyLine[]>([]);
  matched = $state(false);
  #busy = $state(false);
  #problem = $state("");
  #copied = $state("");
  passphrase = $state("");
  #nodeChoice = $state("");
  #testFailure = $state("");
  // True when the install on the node did not check that sshd reads the key file.
  #sshdSkipped = $state(false);
  /** True for a target that is not a node of this hub. */
  readonly external = $derived(this.#target?.managedHost === undefined);
  /** The nodes of the target that have access on and a source address. The sheet offers a choice when there are two or more. */
  readonly allowed = $derived(this.#allowedNodes());
  readonly #node = $derived(this.allowed.includes(this.#nodeChoice) ? this.#nodeChoice : (this.allowed[0] ?? ""));
  readonly #needsScript = $derived(this.#step === "install" && this.external && this.#installLine === "");
  /** The step number, from 1. 0 while the target loads. */
  readonly position = $derived(this.#step ? WIZARD_STEPS.indexOf(this.#step) + 1 : 0);

  constructor(opts: WizardOptions) {
    this.#opts = opts;
    this.#hosts = createHostsQuery(opts.client);
    this.#calls = createCalls(opts.client);
    this.loaded = createLoadedQuery(opts);
    this.script = createScriptQuery(
      opts.client,
      () => this.#target?.id ?? "",
      () => this.#needsScript,
    );
  }

  get step() {
    return this.#step;
  }

  get target() {
    return this.#target;
  }

  get hosts() {
    return this.#hosts.data;
  }

  get notes() {
    return this.#notes;
  }

  get installLine() {
    return this.#installLine;
  }

  get found() {
    return this.#found;
  }

  get busy() {
    return this.#busy;
  }

  get problem() {
    return this.#problem;
  }

  get copied() {
    return this.#copied;
  }

  /** The node that the scan and the test use: the one the owner chose, or the first allowed one. */
  get node() {
    return this.#node;
  }

  set node(value: string) {
    this.#nodeChoice = value;
  }

  get testFailure() {
    return this.#testFailure;
  }

  get sshdSkipped() {
    return this.#sshdSkipped;
  }

  submitForm = (body: NewTarget) =>
    this.#act(async () => {
      this.#target = await this.#calls.create.mutateAsync(body);
      this.#step = "key";
    });

  makeKey = () =>
    this.#act(async () => {
      try {
        const made = await this.#withUnlock(
          (unlock) => this.#calls.key.mutateAsync({ id: this.#target!.id, unlock }),
          this.#opts.status().hasKeys === false,
        );
        this.#installLine = made.installLine;
        this.#notes = made.notes;
        this.#step = "hostkey";
      } finally {
        this.#calls.key.reset();
      }
    });

  scanKey = () =>
    this.#act(async () => {
      this.matched = false;
      this.#found = (await this.#calls.scan.mutateAsync({ id: this.#target!.id, node: this.#node })).keys;
      if (this.#found.length === 0) throw new Error("The scan found no host key.");
    });

  pinScanned = () =>
    this.#act(async () => {
      const chosen = this.#found.find((item) => item.line.startsWith("ssh-ed25519 ")) ?? this.#found[0];
      if (!this.matched || !chosen) return;
      this.#target = await this.#calls.pin.mutateAsync({ id: this.#target!.id, hostKey: chosen.line });
      this.#step = "install";
    });

  pinManagedKey = () =>
    this.#act(async () => {
      this.#found = (await this.#calls.pinFromNode.mutateAsync(this.#target!.id)).keys;
      this.#step = "install";
    });

  installOnNode = () =>
    this.#act(async () => {
      const answer = await this.#calls.authorize.mutateAsync(this.#target!.id);
      this.#sshdSkipped = answer.sshdCheck === "skipped";
      this.#step = "test";
    });

  /** The owner says that the line or the script is on the target. */
  installed = () => {
    this.#step = "test";
  };

  runTest = () =>
    this.#act(async () => {
      this.#testFailure = "";

      try {
        const result = await this.#withUnlock((unlock) =>
          this.#calls.test.mutateAsync({ id: this.#target!.id, node: this.#node, unlock }),
        );

        if (result.ok) this.#step = "done";
        else this.#testFailure = result.error ?? "The test failed.";
      } finally {
        this.#calls.test.reset();
      }
    });

  copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      this.#copied = label;
    } catch {
      this.#copied = "";
      this.#problem = "The browser did not allow the copy. Select the text and copy it.";
    }
  };

  #targetLoaded(): boolean {
    return this.loaded.data !== undefined;
  }

  #first() {
    return untrack(() => this.loaded.data);
  }

  #firstStep(): WizardStep | null {
    if (!this.#opts.targetId) return "form";
    if (!this.#hasData) return null;
    return firstStep(this.#first()!);
  }

  // The nodes of the target with access on and a source address, in the order of the target. Only these can run a scan
  // or a test.
  #allowedNodes(): string[] {
    const nodes = this.#opts.status().nodes;
    return (this.#target?.nodes ?? []).filter((host) =>
      nodes.some((item) => item.host === host && item.enabled && item.sourceAddress !== ""),
    );
  }

  async #act(call: () => Promise<void>) {
    this.#busy = true;
    this.#problem = "";

    try {
      await call();
    } catch (error) {
      this.#problem = error instanceof Error ? error.message : "The call failed.";
    } finally {
      this.#busy = false;
    }
  }

  // A new unlock for one call. The secret is in this call and its caller only. The passphrase field is cleared when
  // the call ends, whatever the answer.
  async #withUnlock<T>(use: (unlock: Unlock) => Promise<T>, isNew = false): Promise<T> {
    const status = this.#opts.status();
    if (status.method !== "prf" && isNew && !longEnough(this.passphrase)) throw new Error(TOO_SHORT);

    try {
      return await use(await makeUnlock(status, this.passphrase, () => getSalt(this.#target!.id)));
    } finally {
      this.passphrase = "";
    }
  }
}

const createScriptQuery = (client: QueryClient, targetId: () => string, needsScript: () => boolean) =>
  createQuery(
    () => provisionQuery(targetId(), needsScript()),
    () => client,
  );

export const createTargetWizardModel = (opts: WizardOptions) => new TargetWizardModel(opts);
