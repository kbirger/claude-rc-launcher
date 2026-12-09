import type { Config } from "../config/parse";
import type { Instances } from "../instances";
import { CloneCleanup } from "../instances/CloneCleanup";
import { CloneJobs } from "../instances/CloneJobs";
import { createCloner } from "../instances/cloner";
import type { Cloner, ClonerParts } from "../instances/cloner";
import { missingTool } from "../instances/commandtext";
import { bunLoginSpawner, systemLoginClock } from "../instances/ghlogin";
import type { LoginClock, LoginSpawner } from "../instances/ghlogin";
import { GhLogins } from "../instances/GhLogins";
import { adoptNewDir } from "../instances/ownedir";
import type { AdoptDir } from "../instances/ownedir";
import { RepoLister } from "../instances/RepoLister";
import type { IdentityFor } from "../shared/asuser";
import { bunRunner } from "../shared/runner";
import type { Runner } from "../shared/runner";
import { replaced } from "./replace";

/** Adds a folder to the trust list of a user. A no-op for a trusted folder. */
type TrustFolder = (user: string | undefined, path: string) => Promise<void>;

export interface ClonerDeps {
  cfg: Config;
  run: Runner;
  identityFor: IdentityFor;
  /** Starts a `gh auth login`. Required, because it starts a process. */
  spawnLogin: LoginSpawner;
  loginClock?: LoginClock;
  /** Gives the new folder to the user through an open handle, after checking it (the default is `adoptNewDir`). */
  adoptDir?: AdoptDir;
  /** Adds the new folder to the trust list of the clone's user. A failure does not fail the clone. */
  trustFolder?: TrustFolder;
  /** Milliseconds, for the repo list deadline. */
  now?: () => number;
}

function cloneJobs(deps: ClonerDeps, cleanup: Pick<CloneCleanup, "remove">): CloneJobs {
  return new CloneJobs({
    cfg: deps.cfg,
    run: deps.run,
    identityFor: deps.identityFor,
    adoptDir: deps.adoptDir ?? adoptNewDir,
    clock: deps.loginClock ?? systemLoginClock,
    cleanup,
    ...(deps.trustFolder ? { trustFolder: deps.trustFolder } : {}),
  });
}

export interface ClonerWiring extends ClonerParts {
  cleanup: Pick<CloneCleanup, "remove">;
}

export function clonerFor(deps: ClonerDeps, replace: Partial<ClonerWiring> = {}): Cloner {
  const cleanup = replaced(replace, "cleanup", () => new CloneCleanup(deps.run));

  return createCloner({
    identityFor: deps.identityFor,
    logins: replaced(
      replace,
      "logins",
      () =>
        new GhLogins({
          run: deps.run,
          identityFor: deps.identityFor,
          spawn: deps.spawnLogin,
          clock: deps.loginClock ?? systemLoginClock,
          missingTool,
        }),
    ),
    jobs: replaced(replace, "jobs", () => cloneJobs(deps, cleanup)),
    lister: replaced(replace, "lister", () => new RepoLister(deps.run, deps.now ?? Date.now)),
  });
}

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
    /** For tests. Production call sites pass none. */
    spawnLogin?: LoginSpawner;
  } = {},
): Cloner | undefined {
  if (!identityFor) return undefined;
  const { run = bunRunner, spawnLogin = bunLoginSpawner, trustFolder, ...extra } = options;
  if (!trustFolder) throw new Error("the node can run commands as an instance user but cannot trust a cloned folder");
  return clonerFor({ cfg, run, spawnLogin, identityFor, trustFolder, ...extra });
}

/**
 * The cloner that `startNode` and `startHub` build: `serviceCloner` with the trust step of the instances. Give the base
 * instances of the driver, not a wrapper. `options` is for tests.
 */
export function instanceCloner(
  cfg: Config,
  instances: Instances,
  identityFor: IdentityFor | undefined,
  options: { run?: Runner; adoptDir?: AdoptDir; spawnLogin?: LoginSpawner } = {},
): Cloner | undefined {
  return serviceCloner(cfg, identityFor, {
    ...options,
    ...(instances.trustFolder ? { trustFolder: instances.trustFolder.bind(instances) } : {}),
  });
}
