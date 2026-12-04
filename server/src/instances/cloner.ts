import type { Config } from "../config";
import type { IdentityFor } from "../shared/asuser";
import { bunRunner } from "../shared/runner";
import type { Runner } from "../shared/runner";
import { CloneJobs } from "./CloneJobs";
import { missingTool } from "./commandtext";
import { createLoginManager, realLoginClock } from "./ghlogin";
import type { LoginClock, LoginSpawner } from "./ghlogin";
import { adoptNewDir } from "./ownedir";
import type { AdoptDir } from "./ownedir";
import { RepoLister } from "./RepoLister";
import type { RepoGroup } from "./RepoLister";
import type { Instances } from "./types";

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

export function createCloner(deps: {
  cfg: Config;
  run: Runner;
  identityFor: IdentityFor;
  spawnLogin?: LoginSpawner;
  loginClock?: LoginClock;
  /** Gives the new folder to the user through an open handle, after checking it (the default is `adoptNewDir`). */
  adoptDir?: AdoptDir;
  /** Adds the new folder to the trust list of the clone's user. A failure does not fail the clone. */
  trustFolder?: (user: string | undefined, path: string) => Promise<void>;
  /** Milliseconds, for the repo list deadline. */
  now?: () => number;
}): Cloner {
  const logins = createLoginManager({
    run: deps.run,
    identityFor: deps.identityFor,
    spawn: deps.spawnLogin,
    clock: deps.loginClock,
    missingTool,
  });
  const jobs = new CloneJobs({
    cfg: deps.cfg,
    run: deps.run,
    identityFor: deps.identityFor,
    adoptDir: deps.adoptDir ?? adoptNewDir,
    clock: deps.loginClock ?? realLoginClock,
    ...(deps.trustFolder ? { trustFolder: deps.trustFolder } : {}),
  });
  const lister = new RepoLister(deps.run, deps.now ?? Date.now);

  return {
    cloneStart: (input) => jobs.start(input),
    cloneStatus: (id) => jobs.status(id),
    repos: async (user) => lister.list(await deps.identityFor(user)),
    activeClones: () => jobs.activeTargets(),
    loginStart: (user) => logins.start(user),
    loginStatus: (id) => logins.status(id),
  };
}

/** Adds a folder to the trust list of a user. A no-op for a trusted folder. */
type TrustFolder = (user: string | undefined, path: string) => Promise<void>;

/**
 * The cloner of a node that can run commands as an instance user, or `undefined` for a node that cannot (the Windows
 * driver has no `identityFor`). The identity comes from the driver as it is. A node with `identityFor` must also give
 * `trustFolder`: a cloner never runs without its trust step, so a missing one fails the start.
 */
export function serviceCloner(
  cfg: Config,
  identityFor: IdentityFor | undefined,
  options: {
    /** Adds the new folder to the trust list of the clone's user. Required when `identityFor` is given. */
    trustFolder?: TrustFolder;
    /** For tests. Production call sites pass none. */
    run?: Runner;
    /** For tests. Production call sites pass none. */
    adoptDir?: AdoptDir;
  } = {},
): Cloner | undefined {
  if (!identityFor) return undefined;
  const { run = bunRunner, trustFolder, ...extra } = options;
  if (!trustFolder) throw new Error("the node can run commands as an instance user but cannot trust a cloned folder");
  return createCloner({ cfg, run, identityFor, trustFolder, ...extra });
}

/**
 * The cloner that `startNode` and `startHub` build: `serviceCloner` with the trust step of the instances. Give the base
 * instances of the driver, not a wrapper. `options` is for tests.
 */
export function instanceCloner(
  cfg: Config,
  instances: Instances,
  identityFor: IdentityFor | undefined,
  options: { run?: Runner; adoptDir?: AdoptDir } = {},
): Cloner | undefined {
  return serviceCloner(cfg, identityFor, {
    ...options,
    ...(instances.trustFolder ? { trustFolder: instances.trustFolder.bind(instances) } : {}),
  });
}
