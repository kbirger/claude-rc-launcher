import type { CommandRun } from "./commandrun";
import { ExitError } from "./creds";
import { HubError } from "./hub";
import { isObject } from "./json";

const LOGIN_POLL_MS = 3000;

interface RepoGroups {
  groups: { owner: string; repos: { name: string; private?: boolean; pushedAt?: string }[] }[];
}

/** The owner on one line and its repos below, two spaces in. */
function formatRepoGroups(repoGroups: RepoGroups): string {
  if (repoGroups.groups.length === 0) return "no repos";
  return repoGroups.groups
    .map((group) =>
      [group.owner, ...group.repos.map((repo) => `  ${repo.name}${repo.private ? " (private)" : ""}`)].join("\n"),
    )
    .join("\n");
}

/** True for the 409 of the hub that says that the user has not signed in to the code host yet. */
function isLoginRequired(error: unknown): boolean {
  return (
    error instanceof HubError &&
    error.status === 409 &&
    isObject(error.body) &&
    error.body.code === "github-login-required"
  );
}

/** `repos`: lists the repos of the signed-in GitHub user. */
export async function reposCommand(run: CommandRun): Promise<void> {
  await run.requireUserSupport();
  const { flags } = run;
  let repoGroups: RepoGroups;

  try {
    repoGroups = await run.requestOrCannotClone<RepoGroups>(
      "GET",
      `${run.host}/github/repos${flags.user !== undefined ? `?user=${encodeURIComponent(flags.user)}` : ""}`,
    );
  } catch (error) {
    if (isLoginRequired(error)) throw new ExitError('GitHub login required. Run "claude-rc gh-login"', 1);
    throw error;
  }

  run.show(repoGroups, () => formatRepoGroups(repoGroups));
}

/** `gh-login`: prints a one-time code and waits until the user has entered it on the page. */
export async function ghLoginCommand(run: CommandRun): Promise<void> {
  await run.requireUserSupport();
  const { flags } = run;
  const login = await run.requestOrCannotClone<{ id: string; code: string; url: string }>(
    "POST",
    `${run.host}/github/login`,
    flags.user !== undefined ? { user: flags.user } : {},
  );

  // The one-time code is only printed, never saved.
  if (flags.json) run.out(JSON.stringify({ code: login.code, url: login.url }));
  else run.out(`Open ${login.url} and enter the code ${login.code}`);
  const pollState = await run.poll({
    path: `${run.host}/github/login/${encodeURIComponent(login.id)}`,
    intervalMs: LOGIN_POLL_MS,
    keep: "pending",
    lost: (last) => `lost track of the GitHub login${last ? ` (${last})` : ""}. Run "claude-rc gh-login" again`,
    timeout: "GitHub login timed out",
  });
  if (pollState.state !== "done") throw new ExitError(pollState.error ?? "GitHub login failed", 1);
  run.out(flags.json ? JSON.stringify({ state: "done" }) : "signed in");
}
