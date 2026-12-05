import { createQuery, type QueryClient } from "@tanstack/svelte-query";
import {
  DEFAULT_SETTINGS,
  settingsHelpQuery,
  type InstanceSettings,
  type SettingsHelp,
  type SettingsPatch,
} from "../instances";

const createHelpQuery = (host: string, client: QueryClient) =>
  createQuery(
    () => settingsHelpQuery(host),
    () => client,
  );

const isSettings = (value: unknown): value is InstanceSettings =>
  !!value &&
  typeof (value as InstanceSettings).createSession === "boolean" &&
  ((value as InstanceSettings).spawnMode === "same-dir" || (value as InstanceSettings).spawnMode === "worktree");

function nodeDefaults(help: SettingsHelp | null): InstanceSettings {
  return isSettings(help?.defaults)
    ? { createSession: help.defaults.createSession, spawnMode: help.defaults.spawnMode }
    : DEFAULT_SETTINGS;
}

function diff(instanceSettings: InstanceSettings, base: InstanceSettings): SettingsPatch {
  return {
    ...(instanceSettings.createSession !== base.createSession ? { createSession: instanceSettings.createSession } : {}),
    ...(instanceSettings.spawnMode !== base.spawnMode ? { spawnMode: instanceSettings.spawnMode } : {}),
  };
}

/**
 * The instance settings in the New dialog. The form starts at the node defaults, which the operator list decides. An
 * older node sends none: then the built-in values. Only the fields that differ from the node defaults go to the node.
 * It must run inside a component or an $effect.root, because it makes a query.
 */
export class SettingsForm {
  // The settings that the user changed from the node defaults. After a 428 they are the changes of that start.
  #picked = $state<SettingsPatch>({});
  readonly #helpQuery: ReturnType<typeof createHelpQuery>;
  // An old node (no settings route) or an error: no settings part, no message, and the start sends no settings.
  readonly help = $derived(this.#answer());
  readonly #seed = $derived(nodeDefaults(this.help));
  readonly #current = $derived<InstanceSettings>({ ...this.#seed, ...this.#picked });
  readonly #changes = $derived(diff(this.#current, this.#seed));

  constructor(host: string, client: QueryClient, initial: SettingsPatch | undefined) {
    this.#helpQuery = createHelpQuery(host, client);
    this.#picked = { ...(initial ?? {}) };
  }

  #answer(): SettingsHelp | null {
    return this.#helpQuery.data ?? null;
  }

  get settings(): InstanceSettings {
    return this.#current;
  }

  set settings(instanceSettings: InstanceSettings) {
    this.#picked = diff(instanceSettings, this.#seed);
  }

  /** What a start sends: the changes from the node defaults. Nothing while the node has no settings part. */
  get startPatch(): SettingsPatch {
    return this.help ? this.#changes : {};
  }

  /** Takes the settings of another start (a prompt that came late). */
  replace(patch: SettingsPatch) {
    this.#picked = { ...patch };
  }
}
