import { untrack } from "svelte";
import { createQuery, type QueryClient } from "@tanstack/svelte-query";
import type { InstanceSettings, SettingsHelp, StartArgs } from "../instances";
import type { DirListing } from "./api";
import { FolderBrowser } from "./folderbrowser.svelte";
import { LatePromptLog } from "./latepromptlog";
import { nodeQuery } from "./queries";
import { SettingsForm } from "./settingsform.svelte";
import { trustStartArgs, type NewInitial, type TrustPrompt } from "./trustprompt";
import { UserChoice } from "./userchoice.svelte";

type NewDialogOptions = {
  host: string;
  client: QueryClient;
  initial: () => NewInitial | undefined;
  busyReason: () => string | undefined;
  /** False for a person who cannot start an instance as another user. The default is true. */
  canChooseUser?: () => boolean;
  onstart: (startArgs: StartArgs) => void;
};

const createNodeQuery = (host: string, client: QueryClient) =>
  createQuery(
    () => nodeQuery(host),
    () => client,
  );

/**
 * The state and rules of the New dialog. NewDialog only draws this.
 * It must run inside a component or an $effect.root, because it makes queries and effects. The host is read once:
 * App remounts the dialog (#key) when the host changes. `initial` is read again: a 428 that comes while the dialog
 * is open hands in a new object, which shows its trust question without a remount.
 */
export class NewDialogModel {
  name = $state("");
  // Set while the machine updates or restarts: a start or a clone can be cut off, so the user must agree first.
  ack = $state(false);
  creating = $state(false);
  folderName = $state("");
  // The trust question of a start that got a 428. It goes before the question about the open folder.
  #trustPrompt = $state<TrustPrompt | null>(null);
  // The clone view is open.
  #cloning = $state(false);
  // True while a clone runs (the panel can be open with no clone running). Close is locked then.
  #cloneBusy = $state(false);
  readonly #opts: NewDialogOptions;
  readonly #users: UserChoice;
  readonly #settings: SettingsForm;
  readonly #browser: FolderBrowser;
  readonly #late: LatePromptLog;
  // An old node or an error: no clone button, no message.
  readonly #nodeQuery: ReturnType<typeof createNodeQuery>;
  readonly needsAck = $derived(this.#mustAgree());
  readonly canClone = $derived(this.#nodeCanClone());
  // The trust question of the open folder, or null when it is trusted or an older node does not say.
  readonly #openPrompt = $derived(this.#openFolderPrompt());
  /** The trust question to show. It comes up as soon as an untrusted folder opens. */
  readonly trustPrompt = $derived(this.#trustPrompt ?? this.#openPrompt);
  /** False for an untrusted folder: only "Trust and start" can start there. */
  readonly canStartPlain = $derived(this.#openPrompt === null);
  /** The question about the open folder has no Cancel: another folder is the way out, and nothing is written before a yes. */
  readonly canCancelTrust = $derived(this.#trustPrompt !== null && this.#trustPrompt.path !== this.#openPrompt?.path);

  constructor(opts: NewDialogOptions) {
    // The dialog opens again after a 428 with the folder, user and name of that start, and its trust question.
    const init = untrack(() => opts.initial());
    const { name = "", trust = null, user, path, settings } = init ?? {};
    this.#opts = opts;
    this.name = name;
    this.#trustPrompt = trust;
    this.#users = new UserChoice(opts.host, opts.client, user, opts.canChooseUser ?? (() => true));
    this.#nodeQuery = createNodeQuery(opts.host, opts.client);
    this.#settings = new SettingsForm(opts.host, opts.client, settings);
    this.#browser = new FolderBrowser({
      host: opts.host,
      client: opts.client,
      path,
      user: () => this.#users.chosen,
      waiting: () => this.#users.pending,
    });
    this.#late = new LatePromptLog(init);
    // The panel only makes sense inside a folder.
    $effect(() => {
      if (this.#browser.atTop && this.#cloning) this.#cloning = false;
    });
    $effect(() => this.#takeLatePrompt());
  }

  get path() {
    return this.#browser.path;
  }

  get user() {
    return this.#users.user;
  }

  get usersInfo() {
    return this.#users.info;
  }

  get chosenUser() {
    return this.#users.chosen;
  }

  get listing() {
    return this.#browser.listing;
  }

  get error() {
    return this.#browser.error;
  }

  get atTop() {
    return this.#browser.atTop;
  }

  get crumbs() {
    return this.#browser.crumbs;
  }

  get mkdirPending() {
    return this.#browser.mkdirPending;
  }

  get cloning() {
    return this.#cloning;
  }

  get cloneBusy() {
    return this.#cloneBusy;
  }

  /** The settings help of the node, or null: then the dialog shows no settings part. */
  get settingsHelp(): SettingsHelp | null {
    return this.#settings.help;
  }

  get settings(): InstanceSettings {
    return this.#settings.settings;
  }

  set settings(instanceSettings: InstanceSettings) {
    this.#settings.settings = instanceSettings;
  }

  go(target?: string) {
    this.#trustPrompt = null;
    this.#browser.go(target);
  }

  changeUser(value: string) {
    this.#users.choose(value);
    this.go(this.#browser.path);
  }

  createFolder() {
    this.#browser.createFolder(this.folderName.trim(), (created) => {
      this.creating = false;
      this.folderName = "";
      this.go(created);
    });
  }

  /** The clone panel finished a clone into `item`: browse it and start there. */
  async cloned(item: string) {
    // The user of the clone. A change of the selector while the listing loads must not change the start.
    const cloneUser = this.#users.chosen;
    // A late prompt that came while the clone view was open stays: the dialog enters `item` but does not start it, and
    // the user picks "Trust and start" or "Start here".
    const late = this.#late.cameDuringClone ? this.#trustPrompt : null;
    this.#cloning = false;
    this.go(item);
    if (late) this.#trustPrompt = late;
    this.#late.loadingCloned = true;

    try {
      await this.#startClonedFolder(item, cloneUser);
    } catch {
      // The browse error shows from the query.
    } finally {
      this.#late.loadingCloned = false;
    }
  }

  start(addTrust = false) {
    this.#startWith(addTrust, this.#browser.listing, this.#users.chosen);
  }

  cancelTrust() {
    this.#trustPrompt = null;
  }

  openClone() {
    this.#late.markCloneOpen();
    this.#cloning = true;
    this.creating = false;
  }

  closeClone() {
    this.#cloning = false;
  }

  /** The clone panel says whether a clone runs. */
  setCloneBusy(busy: boolean) {
    this.#cloneBusy = busy;
  }

  #mustAgree(): boolean {
    return !!this.#opts.busyReason() && !this.ack;
  }

  #openFolderPrompt(): TrustPrompt | null {
    const open = this.#browser.listing;
    return open?.trusted === false ? { path: open.path, user: this.#users.chosen ?? "" } : null;
  }

  #nodeCanClone(): boolean {
    return this.#nodeQuery.data?.clone === true;
  }

  // Start only when the listing is the new folder, the dialog is still there, and no late prompt came;
  // a trust question then comes back for `item`.
  async #startClonedFolder(item: string, cloneUser: string | undefined) {
    const dirListing = await this.#browser.load(item, cloneUser);
    if (dirListing.path === item && this.#browser.path === item && !this.#late.cameDuringClone)
      this.#startWith(false, dirListing, cloneUser);
  }

  // Hands the start to App, which closes the dialog and shows a pending row. It does not wait.
  // A trust start uses the prompt's folder and user, so it works while the listing loads or after a browse error.
  #startWith(addTrust: boolean, dirListing: DirListing | null, entry: string | undefined) {
    if (this.needsAck) return;
    const args = trustStartArgs(this.trustPrompt, dirListing, entry, addTrust);
    if (!args) return;
    this.#opts.onstart({
      path: args.path,
      name: this.name.trim() || undefined,
      user: args.user,
      addTrust: args.addTrust,
      ...this.#settings.startPatch,
    });
  }

  // A new `initial` after creation is a late prompt: a 428 came while the dialog was open. See #applyLatePrompt.
  #takeLatePrompt() {
    const next = this.#opts.initial();
    if (this.#late.accept(next)) untrack(() => this.#applyLatePrompt(next));
  }

  // The late prompt shows its trust question, keeps the typed name, the acknowledgment and the clone view. Outside the
  // clone view, the folder and the user move to the prompt's. In the clone view they stay (a move would empty the
  // listing and close the view); the prompt shows once the view closes. They also stay while the folder of a finished
  // clone loads.
  #applyLatePrompt(next: NewInitial) {
    if (!this.#cloning && !this.#late.loadingCloned) {
      this.go(next.path);
      this.#users.choose(next.user);
    }

    if (next.settings) this.#settings.replace(next.settings);
    this.#trustPrompt = next.trust;
    if (!this.name.trim()) this.name = next.name ?? "";
  }
}

export const createNewDialogModel = (opts: NewDialogOptions) => new NewDialogModel(opts);
