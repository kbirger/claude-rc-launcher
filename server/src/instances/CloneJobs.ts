import type { Stats } from "node:fs";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config";
import { asUser } from "../shared/asuser";
import type { Identity, IdentityFor } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner, RunResult } from "../shared/runner";
import { CloneCleanup } from "./CloneCleanup";
import { missingTool } from "./commandtext";
import { resolveChecked } from "./folders";
import type { LoginClock } from "./ghlogin";
import { DirChanged } from "./ownedir";
import type { AdoptDir, AdoptedDir } from "./ownedir";
import { parseRepoLink } from "./repolink";
import type { RepoRef } from "./repolink";

const CLONE_TIMEOUT_MS = 10 * 60 * 1000;
const CLONE_FORGET_MS = 10 * 60 * 1000;
/** The trust step must not keep a clone job running. */
const TRUST_TIMEOUT_MS = 30 * 1000;
const LOGIN_REQUIRED = "GitHub login required for this repository. Sign in to GitHub on this machine";

type TrustFolder = (user: string | undefined, path: string) => Promise<void>;

export interface CloneJobsDeps {
  cfg: Config;
  run: Runner;
  identityFor: IdentityFor;
  adoptDir: AdoptDir;
  clock: LoginClock;
  /** Adds the new folder to the trust list of the clone's user. A failure does not fail the clone. */
  trustFolder?: TrustFolder;
}

export interface CloneJob {
  state: "running" | "done" | "failed";
  path?: string;
  error?: string;
}

/** What one clone works on: who runs it, what it clones and the folder that it clones into. */
interface CloneTask {
  identity: Identity;
  user: string | undefined;
  ref: RepoRef;
  target: string;
  /** The folder as the owner change left it. `undefined` when the clone runs as the node's own user. */
  adopted: AdoptedDir | undefined;
}

const isSameInode = (info: Stats, adopted: AdoptedDir) => info.dev === adopted.dev && info.ino === adopted.ino;

/** The clone jobs of a node: it makes the folder, hands it to the user, runs `git clone` and keeps the result for a while. */
export class CloneJobs {
  private readonly jobs = new Map<string, CloneJob>();
  private readonly active = new Set<string>();
  private readonly cleanup: CloneCleanup;

  constructor(private readonly deps: CloneJobsDeps) {
    this.cleanup = new CloneCleanup(deps.run);
  }

  /** The real paths of the folders that a clone is still writing to. */
  activeTargets(): string[] {
    return [...this.active];
  }

  status(id: string): Promise<CloneJob> {
    const response = this.jobs.get(id);
    if (!response) return Promise.reject(new HttpError(404, "unknown clone"));
    return Promise.resolve({
      state: response.state,
      ...(response.path !== undefined ? { path: response.path } : {}),
      ...(response.error !== undefined ? { error: response.error } : {}),
    });
  }

  async start(input: { repo: string; parent: string; user?: string }): Promise<{ id: string; path: string }> {
    const ref = parseRepoLink(input.repo);
    const identity = await this.deps.identityFor(input.user);
    const resolved = await resolveChecked(input.parent, this.deps.cfg.roots);
    const target = join(resolved, ref.dirName);
    await this.createFolder(target);
    this.active.add(target);
    const adopted = await this.claimFolder(identity, target);
    const jobId = crypto.randomUUID().replaceAll("-", "");
    const job: CloneJob = { state: "running" };
    this.jobs.set(jobId, job);
    this.track(jobId, job, { identity, user: input.user, ref, target, adopted });
    return { id: jobId, path: target };
  }

  private async createFolder(target: string): Promise<void> {
    try {
      await mkdir(target);
    } catch (caught) {
      if ((caught as NodeJS.ErrnoException).code === "EEXIST") throw new HttpError(409, "already exists");
      console.error("cannot create clone folder:", caught);
      throw new HttpError(400, "cannot create directory");
    }
  }

  // Only an empty folder is removed here: git has not run yet.
  private async refuse(target: string, message: string, detail?: unknown): Promise<never> {
    if (detail !== undefined) console.error(`${message}:`, detail);
    await rmdir(target).catch(() => {});
    this.active.delete(target);
    throw new HttpError(500, message);
  }

  /** Gives the folder to the user and checks that the path still names it. Refuses and removes the folder if not. */
  private async claimFolder(identity: Identity, target: string): Promise<AdoptedDir | undefined> {
    const adopted = await this.adoptOwner(identity, target);
    // A second check by path before git runs: the path must still name that folder.
    if (!(await this.isStillTheFolder(target, adopted))) await this.refuse(target, "clone folder changed");
    return adopted;
  }

  // The instance user can write to the parent, so it can swap the folder before the owner change.
  // adoptDir checks the folder through an open handle and changes the owner through that same handle.
  private async adoptOwner(identity: Identity, target: string): Promise<AdoptedDir | undefined> {
    const { uid, gid } = identity;
    if (uid === undefined || gid === undefined) return undefined;

    try {
      return await this.deps.adoptDir(target, { uid, gid });
    } catch (error) {
      if (error instanceof DirChanged) return this.refuse(target, "clone folder changed", error);
      return this.refuse(target, "cannot set directory owner", error);
    }
  }

  private async isStillTheFolder(target: string, adopted: AdoptedDir | undefined): Promise<boolean> {
    try {
      const info = await lstat(target);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      if (adopted) return isSameInode(info, adopted);
      const uid = process.getuid?.();
      return uid === undefined || info.uid === uid;
    } catch {
      return false;
    }
  }

  private track(jobId: string, job: CloneJob, task: CloneTask): void {
    void this.clone(task)
      .then(
        (real) => {
          job.path = real;
          job.state = "done";
        },
        async (entry: unknown) => {
          await this.cleanup.remove(task.identity, task.target);
          job.error = entry instanceof HttpError ? entry.message : "clone failed";
          if (!(entry instanceof HttpError)) console.error("clone failed:", entry);
          job.state = "failed";
        },
      )
      .catch((error: unknown) => {
        console.error("clone job error:", error);
        job.state = "failed";
        job.error ??= "clone failed";
      })
      .finally(() => {
        this.active.delete(task.target);
        this.deps.clock.setTimeout(() => {
          this.jobs.delete(jobId);
        }, CLONE_FORGET_MS);
      });
  }

  /** Runs `git clone` and returns the real path of the new folder. */
  private async clone(task: CloneTask): Promise<string> {
    const harness = asUser(task.identity, "git", [
      "-c",
      "credential.helper=!gh auth git-credential",
      "clone",
      "-q",
      "--",
      task.ref.url,
      task.target,
    ]);
    const runResult = await this.deps.run(harness.cmd, harness.args, {
      env: harness.env,
      timeoutMs: CLONE_TIMEOUT_MS,
    });
    this.checkResult(harness.cmd, runResult);
    const real = await realpath(task.target);
    await resolveChecked(real, this.deps.cfg.roots);
    await this.trust(task, real);
    return real;
  }

  private checkResult(cmd: string, runResult: RunResult): void {
    if (runResult.timedOut) throw new HttpError(504, "clone timed out");

    if (runResult.code === 127) {
      throw new HttpError(400, `${missingTool(cmd, runResult.stderr, "git")} is not installed`);
    }

    if (runResult.code !== 0) throw this.failure(runResult);
  }

  private failure(runResult: RunResult): HttpError {
    // A private repo with no usable login: git wanted to ask for a user name.
    if (/could not read Username|terminal prompts disabled/i.test(runResult.stderr))
      return new HttpError(400, LOGIN_REQUIRED);

    const lines = runResult.stderr
      .split("\n")
      .map((part) => part.trim())
      .filter(Boolean);
    const first = lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines.at(-1) ?? `exit ${runResult.code}`;
    return new HttpError(400, `clone failed: ${first}`);
  }

  // Before the job is done, so the client never starts an instance ahead of the trust. A failure leaves the normal trust question.
  private async trust(task: CloneTask, real: string): Promise<void> {
    const { trustFolder } = this.deps;
    if (!trustFolder) return;

    try {
      await this.trustWithinLimit(trustFolder, task, real);
    } catch (caught) {
      console.error(`cannot trust cloned folder ${real}: ${caught instanceof Error ? caught.message : String(caught)}`);
    }
  }

  private async trustWithinLimit(trustFolder: TrustFolder, task: CloneTask, real: string): Promise<void> {
    const { clock } = this.deps;
    let timer: unknown;

    try {
      if (!(await this.isUnchanged(task, real).catch(() => false))) throw new Error("folder changed");
      const limit = new Promise<never>((_unused, reject) => {
        timer = clock.setTimeout(() => {
          reject(new Error("timed out"));
        }, TRUST_TIMEOUT_MS);
      });
      await Promise.race([trustFolder(task.user, real), limit]);
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
    }
  }

  // Trust only the folder this job created: the user can swap it for a symlink while git runs.
  private async isUnchanged(task: CloneTask, real: string): Promise<boolean> {
    if (real !== task.target) return false;
    const info = await lstat(task.target);
    return info.isDirectory() && !info.isSymbolicLink() && (!task.adopted || isSameInode(info, task.adopted));
  }
}
