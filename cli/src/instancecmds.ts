import type { Flags } from "./args";
import { errorText, need, shellQuote } from "./commandrun";
import type { CommandRun, Instance } from "./commandrun";
import { ExitError } from "./creds";
import { HubError } from "./hub";

const CLONE_POLL_MS = 2000;

/** The body of the request that starts an instance. Only the given fields are set. */
function startBody(run: CommandRun, path: string) {
  const { flags } = run;
  return {
    path,
    ...run.wantedSettings(),
    ...(flags.name ? { name: flags.name } : {}),
    ...(flags.user !== undefined ? { user: flags.user } : {}),
    ...(flags.force ? { addTrust: true } : {}),
  };
}

/** The flags that `start` needs again after a clone: the name, the host and the user. */
function startFlagText(flags: Flags): string {
  const name = flags.name ? ` --name ${shellQuote(flags.name)}` : "";
  const host = flags.host ? ` --host ${shellQuote(flags.host)}` : "";
  const user = flags.user !== undefined ? ` --user ${shellQuote(flags.user)}` : "";
  return `${name}${host}${user}`;
}

/** The error for a 428: the folder is not trusted yet. */
function trustError(flags: Flags, error: HubError, path: string, cloned: boolean): ExitError {
  // An older hub drops addTrust, so --force can still end in a 428.
  if (flags.force) {
    const where = cloned ? ` The repository was cloned to ${path}` : "";
    return new ExitError(`${error.message}. The host did not accept --force. Update the hub and the node.${where}`, 1);
  }

  if (cloned)
    return new ExitError(
      `${error.message}. The repository was cloned to ${path}. Run "claude-rc start ${shellQuote(path)} --force${startFlagText(flags)}" to trust it and start`,
      1,
    );

  return new ExitError(`${error.message}. Use --force to trust it`, 1);
}

/** What a failed start turns into. After a clone, the text also says where the folder is. */
function startError(flags: Flags, error: unknown, path: string, cloned: boolean): Error {
  if (error instanceof HubError && error.status === 428) return trustError(flags, error, path, cloned);
  // The folder stays on disk, so tell the user where it is.
  if (cloned && error instanceof ExitError)
    return new ExitError(`${error.message}. The repository was cloned to ${path}`, error.code);
  return error instanceof Error ? error : new Error(errorText(error));
}

/** Starts an instance in `path`. Shared by `start` and `clone`. */
async function startInstance(run: CommandRun, path: string, cloned = false): Promise<void> {
  const body = startBody(run, path);
  let instance: Instance;

  try {
    instance = await run.hub.request<Instance>("POST", `${run.host}/instances`, body);
  } catch (error) {
    throw startError(run.flags, error, path, cloned);
  }

  run.show(instance, () => instance.id);
}

/** `start <path>`. */
export async function startCommand(run: CommandRun): Promise<void> {
  need(
    run.args,
    1,
    "start <path> [--name <n>] [--user <u>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]",
  );
  run.wantedSettings();
  await run.requireUserSupport();
  await run.requireSettingsSupport();
  await startInstance(run, run.args[0]);
}

/** `clone <repo> <parent>`: clones a repository, waits for it and starts an instance in the clone. */
export async function cloneCommand(run: CommandRun): Promise<void> {
  need(
    run.args,
    2,
    "clone <repo> <parent> [--user <u>] [--name <n>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]",
  );
  // The settings are checked before the clone, so a bad flag or an old node fails before anything is made.
  run.wantedSettings();
  await run.requireUserSupport();
  await run.requireSettingsSupport();
  const [repo, parent] = run.args;
  const { flags } = run;
  const job = await run.requestOrCannotClone<{ id: string; path: string }>("POST", `${run.host}/clone`, {
    repo,
    parent,
    ...(flags.user !== undefined ? { user: flags.user } : {}),
  });

  if (!flags.json) run.out(`cloning ${repo}...`);
  const pollState = await run.poll({
    path: `${run.host}/clone/${encodeURIComponent(job.id)}`,
    intervalMs: CLONE_POLL_MS,
    keep: "running",
    lost: (last) => `lost track of the clone${last ? ` (${last})` : ""}. Check the folder before trying again`,
    timeout: "clone timed out",
  });
  if (pollState.state !== "done") throw new ExitError(pollState.error ?? "clone failed", 1);
  await startInstance(run, pollState.path ?? job.path, true);
}
