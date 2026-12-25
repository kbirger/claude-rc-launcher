import { createMutation, createQuery, useMutationState, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { untrustedPrompt, type TrustPrompt } from "../../shared/untrusted";
import {
  DEFAULT_SETTINGS,
  type Instance,
  type InstanceSettings,
  type SettingsPatch,
  type updateInstanceSettings,
} from "./api";
import {
  pauseInstanceMutation,
  restartInstanceMutation,
  resumeInstanceMutation,
  stopInstanceMutation,
  updateSettingsMutation,
  type RestartArgs,
  type SettingsArgs,
  type StartArgs,
} from "./mutations";
import { mergePending } from "./pending";
import { instancesQuery, settingsHelpQuery } from "./queries";
import { createHostStreamError, createPageClock, createStopErrors } from "./listparts.svelte";

type InstancesOptions = { host: string; client: QueryClient; startError?: () => string };

const idOf = (variables: unknown) => (typeof variables === "string" ? variables : (variables as { id: string }).id);

// The ids of the instances with an action of this kind in flight, anywhere (also one that another observer started).
const pendingIds = (host: string, client: QueryClient, action: string) =>
  useMutationState(
    {
      filters: { mutationKey: ["instances", host, action], status: "pending" },
      select: (mutation) => idOf(mutation.state.variables),
    },
    client,
  );

const createListQuery = (opts: InstancesOptions) =>
  createQuery(
    () => instancesQuery(opts.host),
    () => opts.client,
  );

// Null for an old node (no settings route) and for a failed read: the list then shows no settings controls and no message.
const createHelpQuery = (opts: InstancesOptions) =>
  createQuery(
    () => settingsHelpQuery(opts.host),
    () => opts.client,
  );

const createActions = ({ host, client }: InstancesOptions) => ({
  stop: createMutation(
    () => stopInstanceMutation(host, client),
    () => client,
  ),
  pause: createMutation(
    () => pauseInstanceMutation(host, client),
    () => client,
  ),
  resume: createMutation(
    () => resumeInstanceMutation(host, client),
    () => client,
  ),
  restart: createMutation(
    () => restartInstanceMutation(host, client),
    () => client,
  ),
});

// The instances that have an action in flight, by kind of action. The list shows each as a pending row.
const createPendingActions = ({ host, client }: InstancesOptions) => ({
  stopping: pendingIds(host, client, "stop"),
  pausing: pendingIds(host, client, "pause"),
  resuming: pendingIds(host, client, "resume"),
  restarting: pendingIds(host, client, "restart"),
  applying: pendingIds(host, client, "settings"),
});

const createStarting = ({ host, client }: InstancesOptions) =>
  useMutationState(
    {
      filters: { mutationKey: ["instances", host, "start"], status: "pending" },
      select: (mutation) => mutation.state.variables as StartArgs,
    },
    client,
  );

// Every failed stop keeps its own message: the mutation cache holds them all, whatever observer started the stop.
const createStopFailures = ({ host, client }: InstancesOptions) =>
  useMutationState(
    {
      filters: { mutationKey: ["instances", host, "stop"], status: "error" },
      select: (mutation) => ({
        key: mutation.mutationId,
        message: mutation.state.error instanceof ApiError ? mutation.state.error.message : "Failed to stop",
      }),
    },
    client,
  );

type Runner = { mutate(id: string, options: { onError: (error: Error) => void }): void };

type RestartOptions = Pick<RestartArgs, "addTrust"> & {
  /** The node refused the restart because the folder is not trusted. Nothing was stopped. */
  onUntrusted?: (prompt: TrustPrompt) => void;
};

/**
 * The state and rules of the instance list for one host. InstanceList only draws this.
 * It must run inside a component or an $effect.root, because it makes queries and effects. The host is read once:
 * App remounts the list (#key) when the host changes.
 */
export class InstancesModel {
  readonly #opts: InstancesOptions;
  readonly #list: ReturnType<typeof createListQuery>;
  readonly #help: ReturnType<typeof createHelpQuery>;
  readonly #actions: ReturnType<typeof createActions>;
  readonly #pending: ReturnType<typeof createPendingActions>;
  readonly #starting: ReturnType<typeof createStarting>;
  readonly #stopFailures: ReturnType<typeof createStopFailures>;
  readonly #clock: ReturnType<typeof createPageClock>;
  readonly #streamError: ReturnType<typeof createHostStreamError>;
  readonly #stopErrors: ReturnType<typeof createStopErrors>;
  // The message of the last pause, resume or restart that failed. The next one clears it.
  #actionError = $state("");
  readonly rows = $derived(this.#mergedRows());
  readonly errors = $derived(this.#errorList());

  constructor(opts: InstancesOptions) {
    this.#opts = opts;
    this.#list = createListQuery(opts);
    this.#actions = createActions(opts);
    this.#pending = createPendingActions(opts);
    this.#help = createHelpQuery(opts);
    this.#starting = createStarting(opts);
    this.#stopFailures = createStopFailures(opts);
    const listTime = () => this.#list.dataUpdatedAt;
    this.#clock = createPageClock(listTime);
    this.#streamError = createHostStreamError(opts.host, opts.client);
    this.#stopErrors = createStopErrors(() => this.#stopFailures, listTime);
  }

  get now() {
    return this.#clock.now;
  }

  /** True until the list has its first answer (an answer or an error), so the list can show a placeholder. */
  get firstLoad() {
    return this.#list.isPending;
  }

  /** True once the list loaded, so an empty list can say "no instances" and not "loading". */
  get loaded() {
    return this.#list.isSuccess;
  }

  /** The settings help of the node, or null: then the list shows no settings controls. */
  get settingsHelp() {
    return this.#help.data ?? null;
  }

  /** Stops the service and keeps the instance in the list. */
  pause(id: string) {
    this.#run(this.#actions.pause, id, "Failed to pause");
  }

  resume(id: string) {
    this.#run(this.#actions.resume, id, "Failed to resume");
  }

  /** Restarts the server of a running instance. The caller asks the user first. A second call while one runs does nothing. */
  restart(id: string, { addTrust, onUntrusted }: RestartOptions = {}) {
    if (this.#pending.restarting.includes(id)) return;
    this.#actionError = "";
    this.#actions.restart.mutate(
      { id, addTrust },
      {
        onError: (error) => {
          const prompt = onUntrusted ? untrustedPrompt(error, { path: "", user: "" }) : null;
          if (prompt) onUntrusted?.(prompt);
          else this.#showActionError(error, "Failed to restart");
        },
      },
    );
  }

  /** The caller asks the user first. This hides the old stop messages and starts the stop. */
  stop(id: string) {
    this.#stopErrors.hideAll();
    this.#actions.stop.mutate(id);
  }

  #run(action: Runner, id: string, fallback: string) {
    this.#actionError = "";
    action.mutate(id, { onError: (error) => this.#showActionError(error, fallback) });
  }

  #showActionError(error: Error, fallback: string) {
    this.#actionError = error instanceof ApiError ? error.message : fallback;
  }

  #mergedRows() {
    const { stopping, pausing, resuming, restarting, applying } = this.#pending;
    return mergePending(this.#list.data ?? [], this.#starting, [
      ...stopping.map((id) => ({ id, kind: "stopping" as const })),
      ...pausing.map((id) => ({ id, kind: "pausing" as const })),
      ...resuming.map((id) => ({ id, kind: "resuming" as const })),
      ...restarting.map((id) => ({ id, kind: "restarting" as const })),
      ...applying.map((id) => ({ id, kind: "applying" as const })),
    ]);
  }

  #loadError(): string {
    if (!this.#list.isError) return "";
    return this.#list.error instanceof ApiError ? this.#list.error.message : "Failed to load instances";
  }

  #errorList(): string[] {
    return [
      this.#loadError(),
      this.#streamError.message,
      ...this.#stopErrors.messages,
      this.#actionError,
      this.#opts.startError?.() ?? "",
    ].filter(Boolean);
  }
}

export const createInstancesModel = (opts: InstancesOptions) => new InstancesModel(opts);

/** An old node leaves a flag out, which means off. */
const flagOf = (value: boolean | undefined) => value ?? false;

const sameSettings = (instanceSettings: InstanceSettings, right: InstanceSettings) =>
  instanceSettings.createSession === right.createSession &&
  instanceSettings.spawnMode === right.spawnMode &&
  flagOf(instanceSettings.sshRequests) === flagOf(right.sshRequests) &&
  flagOf(instanceSettings.sudoRequests) === flagOf(right.sudoRequests);
const isSettings = (value: unknown): value is InstanceSettings =>
  !!value &&
  typeof (value as InstanceSettings).createSession === "boolean" &&
  ((value as InstanceSettings).spawnMode === "same-dir" || (value as InstanceSettings).spawnMode === "worktree");

/** What the node did with a change that it did not apply, by the code of its 409. */
const SETTINGS_OUTCOMES = new Map<unknown, string>([
  ["settings_refused", "The node refused the change."],
  ["settings_failed", "The node undid the change."],
]);

function conflictMessage(conflict: ApiError): string {
  const outcome = SETTINGS_OUTCOMES.get(conflict.body?.code);
  if (outcome) return `${outcome} The old settings stay. Reason: ${conflict.message}`;
  // Another change runs on this instance (a CLI, another tab, a pause or a resume). Nothing was applied or undone.
  return `Another change is running for this folder. Try again in a minute. Reason: ${conflict.message}`;
}

/** The message for a settings change that failed. A 409 with a settings code means the node refused or undid it. Another 409 means another change runs. */
export function settingsErrorMessage(response: unknown): string {
  if (response instanceof ApiError && response.status === 409) return conflictMessage(response);

  // The answer is lost (no connection, or the hub could not reach the node). The node may still run the change.
  if (!(response instanceof ApiError) || response.status === 502) return LOST_ANSWER;
  return response.message;
}

const LOST_ANSWER =
  "The answer did not come back. The change may still be running. Look at the instance list before you try again.";
/** The notice after a change on a paused instance: the node only saved it. */
export const SAVED_NOT_APPLIED =
  "Saved. The new settings start when you resume this folder. The node does not check them before then.";

const REQUEST_FLAGS = ["sshRequests", "sudoRequests"] as const;

/** The fields of `value` that differ from `current`. A missing request flag counts as off. */
function settingsPatch(value: InstanceSettings, current: InstanceSettings): SettingsPatch {
  const patch: SettingsPatch = {};
  if (value.createSession !== current.createSession) patch.createSession = value.createSession;
  if (value.spawnMode !== current.spawnMode) patch.spawnMode = value.spawnMode;

  for (const flag of REQUEST_FLAGS) {
    const next = value[flag] ?? false;
    if (next !== (current[flag] ?? false)) patch[flag] = next;
  }

  return patch;
}

type SettingsDialogOptions = {
  host: string;
  client: QueryClient;
  instance: Instance;
  onclose: () => void;
};

const createSettingsMutation = ({ host, client }: SettingsDialogOptions) =>
  createMutation(
    () => updateSettingsMutation(host, client),
    () => client,
  );

// A change of an instance that runs anywhere (also one that a closed dialog started) makes its dialog busy.
const createRunningChanges = ({ host, client }: SettingsDialogOptions) =>
  useMutationState(
    {
      filters: { mutationKey: ["instances", host, "settings"], status: "pending" },
      select: (item) => (item.state.variables as SettingsArgs).id,
    },
    client,
  );

/**
 * The state and rules of the settings dialog of one instance. InstanceSettingsDialog only draws this.
 * It must run inside a component or an $effect.root. Mount it fresh for each open: it reads the instance once.
 */
export class SettingsDialogModel {
  readonly #opts: SettingsDialogOptions;
  readonly #mutation: ReturnType<typeof createSettingsMutation>;
  readonly #running: ReturnType<typeof createRunningChanges>;
  // The settings that the node has now. A 409 answer sends them again.
  #current = $state<InstanceSettings>(DEFAULT_SETTINGS);
  // The draft starts as a copy of the saved settings and then changes on its own.
  #value = $state<InstanceSettings>(DEFAULT_SETTINGS);
  #error = $state("");
  // Set when the node only saved the change (a paused instance). The dialog then stays open to show it.
  #notice = $state("");
  readonly busy = $derived(this.#isBusy());
  readonly changed = $derived(!sameSettings(this.#value, this.#current));

  constructor(opts: SettingsDialogOptions) {
    this.#opts = opts;
    this.#current = { ...(opts.instance.settings ?? DEFAULT_SETTINGS) };
    this.#value = { ...this.#current };
    this.#mutation = createSettingsMutation(opts);
    this.#running = createRunningChanges(opts);
  }

  get value() {
    return this.#value;
  }

  get error() {
    return this.#error;
  }

  get notice() {
    return this.#notice;
  }

  set(instanceSettings: InstanceSettings) {
    this.#value = instanceSettings;
  }

  /** Sends the changed values. Nothing happens while a change runs or when nothing changed. */
  apply() {
    if (this.busy || !this.changed) return;
    const patch = settingsPatch(this.#value, this.#current);
    this.#error = "";
    this.#notice = "";
    const sent = { ...this.#value };
    this.#mutation.mutate(
      { id: this.#opts.instance.id, patch },
      {
        onSuccess: (data) => this.#applied(data, sent),
        onError: (failure) => this.#refused(failure),
      },
    );
  }

  #isBusy(): boolean {
    return this.#mutation.isPending || this.#running.includes(this.#opts.instance.id);
  }

  // An older node sends no `applied`: that reads as applied.
  #applied(data: Awaited<ReturnType<typeof updateInstanceSettings>> | undefined, sent: InstanceSettings) {
    if (data?.applied !== false) {
      this.#opts.onclose();
      return;
    }

    this.#current = isSettings(data.instance?.settings) ? { ...data.instance.settings } : sent;
    this.#notice = SAVED_NOT_APPLIED;
  }

  #refused(failure: unknown) {
    this.#error = settingsErrorMessage(failure);
    if (failure instanceof ApiError && isSettings(failure.body?.settings)) this.#current = { ...failure.body.settings };
  }
}

export const createSettingsDialogModel = (opts: SettingsDialogOptions) => new SettingsDialogModel(opts);
