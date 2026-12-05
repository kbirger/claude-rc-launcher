import type { IdentityFor } from "../shared/asuser";
import type { CloneJobs } from "./CloneJobs";
import type { createLoginManager } from "./ghlogin";
import type { RepoGroup, RepoLister } from "./RepoLister";

export type { RepoGroup } from "./RepoLister";

export interface Cloner {
  cloneStart(input: { repo: string; parent: string; user?: string }): Promise<{ id: string; path: string }>;
  cloneStatus(id: string): Promise<{ state: "running" | "done" | "failed"; path?: string; error?: string }>;
  repos(user?: string): Promise<{ groups: RepoGroup[] }>;
  loginStart(user?: string): Promise<{ id: string; code: string; url: string }>;
  loginStatus(id: string): Promise<{ state: "pending" | "done" | "failed"; error?: string }>;
  /** The real paths of the folders that a clone is still writing to. */
  activeClones(): string[];
}

/** The parts of a cloner. dependency-injection/cloner.ts makes them. */
export interface ClonerParts {
  logins: Pick<ReturnType<typeof createLoginManager>, "start" | "status">;
  jobs: Pick<CloneJobs, "start" | "status" | "activeTargets">;
  lister: Pick<RepoLister, "list">;
  identityFor: IdentityFor;
}

export function createCloner({ logins, jobs, lister, identityFor }: ClonerParts): Cloner {
  return {
    cloneStart: (input) => jobs.start(input),
    cloneStatus: (id) => jobs.status(id),
    repos: async (user) => lister.list(await identityFor(user)),
    activeClones: () => jobs.activeTargets(),
    loginStart: (user) => logins.start(user),
    loginStatus: (id) => logins.status(id),
  };
}
