import { need, errorText, isHubStatus } from "./commandrun";
import type { CommandRun, Instance, Settings, WantedSettings } from "./commandrun";
import { ExitError } from "./creds";
import { sanitizeLine } from "./format";
import { HubError } from "./hub";
import { isObject } from "./json";

interface SettingsHelp {
  settings: {
    key: string;
    label: string;
    /** An older node leaves it out. */
    values?: { value: unknown; label: string; explanation: string }[];
    limits?: string;
  }[];
}

/** A change of the settings: what the user asked for, what the instance has and what it will have. */
interface SettingsChange {
  want: WantedSettings;
  old: Settings;
  next: Settings;
}

const onOff = (value: boolean) => (value ? "on" : "off");

const describeSettings = (settings: Settings) =>
  `create-session ${onOff(settings.createSession)}, spawn ${sanitizeLine(settings.spawnMode)}`;

/** The settings of the instance, from the instance list. */
async function currentSettings(run: CommandRun, id: string): Promise<Settings> {
  const list = await run.hub.request<Instance[]>("GET", `${run.host}/instances`);
  const inst = list.find((instance) => instance.id === id);
  if (!inst) throw new ExitError(`no instance ${id}`, 1);
  if (!inst.settings) throw new ExitError("this node does not support instance settings. Update the node.", 1);
  return inst.settings;
}

/** The explanations of the settings, or `undefined` when the node has none. */
async function fetchSettingsHelp(run: CommandRun): Promise<SettingsHelp | undefined> {
  try {
    return await run.hub.request<SettingsHelp>("GET", `${run.host}/instance-settings`);
  } catch (error) {
    if (isHubStatus(error, 404)) return undefined;
    throw error;
  }
}

/** Prints the explanation of one setting after an empty line. */
function printSettingHelp(run: CommandRun, setting: SettingsHelp["settings"][number]): void {
  run.out("");
  run.out(`${sanitizeLine(setting.label)} (${sanitizeLine(setting.key)})`);
  for (const value of setting.values ?? [])
    run.out(`  ${sanitizeLine(value.label)}: ${sanitizeLine(value.explanation)}`);
  if (setting.limits) run.out(`  ${sanitizeLine(setting.limits)}`);
}

/** Prints the settings of the instance and, when the node explains them, the explanations. */
async function showSettings(run: CommandRun, old: Settings): Promise<void> {
  if (run.flags.json) {
    run.out(JSON.stringify(old, null, 2));
    return;
  }

  run.out(`create-session: ${onOff(old.createSession)}`);
  run.out(`spawn: ${sanitizeLine(old.spawnMode)}`);
  const help = await fetchSettingsHelp(run);

  if (!help || !Array.isArray(help.settings)) {
    run.out("this node does not offer explanations for the settings");
    return;
  }

  for (const setting of help.settings) printSettingHelp(run, setting);
}

/** One line for each setting that the change changes. */
function listChanges(old: Settings, next: Settings): string[] {
  return [
    ...(next.createSession !== old.createSession
      ? [`create-session: ${onOff(old.createSession)} to ${onOff(next.createSession)}`]
      : []),
    ...(next.spawnMode !== old.spawnMode
      ? [`spawn: ${sanitizeLine(old.spawnMode)} to ${sanitizeLine(next.spawnMode)}`]
      : []),
  ];
}

/** Shows the change and asks. Anything but y or yes ends the command. */
async function confirmChange(run: CommandRun, old: Settings, next: Settings): Promise<void> {
  const changes = listChanges(old, next);
  run.out(changes.length > 0 ? changes.join("\n") : "nothing changes");
  run.out("If the instance runs, a change restarts the server. If it is paused, the change is only saved.");
  const answer = run.readLine ? await run.readLine("Continue? [y/N] ") : "";
  if (!/^(y|yes)$/i.test(answer.trim())) throw new ExitError("not changed", 1);
}

function isSettings(value: unknown): value is Settings {
  return isObject(value) && typeof value.createSession === "boolean" && typeof value.spawnMode === "string";
}

/** The error for a 409: the node refused or failed the change, or another change runs for this folder. */
function conflictError(error: HubError, old: Settings): ExitError {
  const body = isObject(error.body) ? error.body : {};
  const reason = sanitizeLine(body.error ?? error.message);

  if (body.code === "settings_refused" || body.code === "settings_failed") {
    const settings = isSettings(body.settings) ? body.settings : old;
    return new ExitError(`${reason}. Settings stay: ${describeSettings(settings)}`, 1);
  }

  // Another change runs for this folder. Nothing was applied or undone by this call.
  return new ExitError(`Another change is running for this folder. Try again in a minute. Reason: ${reason}`, 1);
}

/** The answer is lost: the hub could not reach the node, or the CLI could not reach the hub. The node may still run the change. */
function isLostAnswer(error: unknown): error is ExitError {
  if (error instanceof HubError) return error.status === 502;
  return error instanceof ExitError && error.code === 1 && error.message.startsWith("cannot reach ");
}

/** What a failed change turns into. */
function changeError(error: unknown, old: Settings): Error {
  if (isHubStatus(error, 409)) return conflictError(error, old);
  if (isLostAnswer(error))
    return new ExitError(
      `${sanitizeLine(error.message)}. The answer did not come back. The change may still be running. Look at the instance list before you try again.`,
      1,
    );
  return error instanceof Error ? error : new Error(errorText(error));
}

/** Sends the change and prints the new settings. */
async function sendChange(run: CommandRun, id: string, change: SettingsChange): Promise<void> {
  const { want, old, next } = change;

  try {
    const response = await run.hub.request<{ instance: Instance; applied?: boolean }>(
      "PATCH",
      `${run.host}/instances/${encodeURIComponent(id)}`,
      want,
    );
    const now = response.instance.settings ?? next;
    run.show(response.instance, () => `changed: ${describeSettings(now)}`);
    // A paused instance only saves the change. With --json, only the instance is printed.
    if (response.applied === false && !run.flags.json)
      run.out("Saved. The new settings start when you resume this folder. The node does not check them before then.");
  } catch (error) {
    throw changeError(error, old);
  }
}

/** `settings <id>`: shows the settings of an instance, or changes them after a question. */
export async function settingsCommand(run: CommandRun): Promise<void> {
  need(run.args, 1, "settings <id> [--create-session|--no-create-session] [--spawn <same-dir|worktree>] [--yes]");
  const want = run.wantedSettings();
  const id = run.args[0];
  const old = await currentSettings(run, id);

  if (Object.keys(want).length === 0) {
    await showSettings(run, old);
    return;
  }

  const next: Settings = {
    createSession: want.createSession ?? old.createSession,
    spawnMode: want.spawnMode ?? old.spawnMode,
  };
  if (!run.flags.yes) await confirmChange(run, old, next);
  await sendChange(run, id, { want, old, next });
}
