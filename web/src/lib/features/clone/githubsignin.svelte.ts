import { untrack } from "svelte";
import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { githubLoginStartMutation, isLoginDone, loginJobQuery, reposQuery } from "./queries";

type SignInOptions = { host: string; client: QueryClient; user: () => string | undefined };

type Job = { host: string; id: string };
type LoginResult = { state: string; error?: string };

const createStartMutation = (opts: SignInOptions) =>
  createMutation(
    () => githubLoginStartMutation(opts.host),
    () => opts.client,
  );

// While no job runs the query is off. A job keeps the host it started on.
const createJobQuery = (opts: SignInOptions, job: () => Job | null) =>
  createQuery(
    () => ({ ...loginJobQuery(job()?.host ?? opts.host, job()?.id ?? ""), enabled: job() !== null }),
    () => opts.client,
  );

/** The GitHub sign-in of the node, by device code: starts it, shows the code and follows the job. */
export class GitHubSignIn {
  // The login code is short-lived and shown once. It is kept in memory only.
  #login = $state<{ code: string; url: string } | null>(null);
  #error = $state("");
  #signingIn = $state(false);
  // It is cleared once the result is handled, which also stops its query.
  #job = $state<Job | null>(null);
  readonly #opts: SignInOptions;
  readonly #startMutation: ReturnType<typeof createStartMutation>;
  readonly #jobQuery: ReturnType<typeof createJobQuery>;

  constructor(opts: SignInOptions) {
    this.#opts = opts;
    this.#startMutation = createStartMutation(opts);
    this.#jobQuery = createJobQuery(opts, () => this.#job);
    // Handle the end of a sign-in once: clearing the job makes the next run return early.
    $effect(() => this.#watchJob());
  }

  get login() {
    return this.#login;
  }

  get loginError() {
    return this.#error;
  }

  get signingIn() {
    return this.#signingIn;
  }

  async start() {
    if (this.#signingIn) return;
    this.#signingIn = true;
    this.#error = "";
    const jobHost = this.#opts.host;

    try {
      const harness = await this.#startMutation.mutateAsync({ user: this.#opts.user() });
      this.#login = { code: harness.code, url: harness.url };
      this.#job = { host: jobHost, id: harness.id };
    } catch (error) {
      this.#signingIn = false;
      this.#error = error instanceof ApiError ? error.message : "Failed to start sign-in";
    }
  }

  #watchJob() {
    if (!this.#job) return;
    const failed = this.#jobQuery.isError;
    const result = this.#jobQuery.data;
    if (!failed && !(this.#jobQuery.isSuccess && isLoginDone(result))) return;
    untrack(() => this.#settle(failed, result));
  }

  #settle(failed: boolean, result: LoginResult | undefined) {
    const jobHost = this.#job!.host;
    this.#job = null;
    this.#login = null;
    this.#signingIn = false;
    if (failed) this.#error = "Lost track of the sign-in. Try again.";
    else if (result?.state === "done") this.#reloadRepos(jobHost);
    else this.#error = result?.error || "Sign-in failed";
  }

  // A reset (not only an invalidate) drops the 409, so the list shows "Loading repos..." while it reloads.
  #reloadRepos(jobHost: string) {
    this.#opts.client.resetQueries({ queryKey: reposQuery(jobHost, this.#opts.user()).queryKey });
  }
}
