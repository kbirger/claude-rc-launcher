import { untrack } from "svelte";
import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { cloneJobQuery, cloneStartMutation, isCloneDone } from "./queries";

type CloneRunOptions = {
  host: string;
  client: QueryClient;
  parent: () => string;
  user: () => string | undefined;
  oncloned: (path: string) => void;
  /** Called at once when a clone starts and when it ends in any way, so the dialog can lock Close. */
  onbusy?: (busy: boolean) => void;
};

type Job = { host: string; id: string };
type CloneResult = { state: string; path?: string; error?: string };

const createStartMutation = (opts: CloneRunOptions) =>
  createMutation(
    () => cloneStartMutation(opts.host),
    () => opts.client,
  );

// While no job runs the query is off. A job keeps the host it started on.
const createJobQuery = (opts: CloneRunOptions, job: () => Job | null) =>
  createQuery(
    () => ({ ...cloneJobQuery(job()?.host ?? opts.host, job()?.id ?? ""), enabled: job() !== null }),
    () => opts.client,
  );

/** One clone of a repo: starts it, follows the job on the node and tells the dialog when it ends. */
export class CloneRun {
  #cloning = $state(false);
  /** The message of the last clone that failed, or an empty text. */
  error = $state("");
  // It is cleared once the result is handled, which also stops its query.
  #job = $state<Job | null>(null);
  readonly #opts: CloneRunOptions;
  readonly #startMutation: ReturnType<typeof createStartMutation>;
  readonly #jobQuery: ReturnType<typeof createJobQuery>;

  constructor(opts: CloneRunOptions) {
    this.#opts = opts;
    this.#startMutation = createStartMutation(opts);
    this.#jobQuery = createJobQuery(opts, () => this.#job);
    // Handle the end of a clone job once: clearing the job makes the next run return early.
    $effect(() => this.#watchJob());
  }

  get cloning() {
    return this.#cloning;
  }

  async start(repo: string) {
    if (!repo.trim() || this.#cloning) return;
    this.#setCloning(true);
    this.error = "";
    const jobHost = this.#opts.host;

    try {
      const { id } = await this.#startMutation.mutateAsync({
        repo: repo.trim(),
        parent: this.#opts.parent(),
        user: this.#opts.user(),
      });
      this.#job = { host: jobHost, id };
    } catch (error) {
      this.#setCloning(false);
      this.error = error instanceof ApiError ? error.message : "Failed to clone";
    }
  }

  /** The component calls this from onDestroy, so the dialog does not stay locked after the panel goes. */
  destroy() {
    if (this.#cloning) this.#opts.onbusy?.(false);
  }

  // Every change of `cloning` goes through here, so the parent hears it at once (an $effect would run later).
  #setCloning(value: boolean) {
    this.#cloning = value;
    this.#opts.onbusy?.(value);
  }

  #watchJob() {
    if (!this.#job) return;
    const failed = this.#jobQuery.isError;
    const result = this.#jobQuery.data;
    if (!failed && !(this.#jobQuery.isSuccess && isCloneDone(result))) return;
    untrack(() => this.#settle(failed, result));
  }

  #settle(failed: boolean, result: CloneResult | undefined) {
    this.#job = null;
    this.#setCloning(false);
    if (failed) this.error = "Lost track of the clone. Check the folder before trying again.";
    else if (result?.state === "done") this.#cloned(result.path);
    else this.error = result?.error || "Clone failed";
  }

  #cloned(path: string | undefined) {
    if (path) this.#opts.oncloned(path);
    else this.error = "The server did not return the folder path.";
  }
}
