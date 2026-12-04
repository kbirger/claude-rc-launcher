import type { QueryClient } from "@tanstack/svelte-query";
import { CloneRun } from "./clonerun.svelte";
import { GitHubSignIn } from "./githubsignin.svelte";
import { RepoList } from "./repolist.svelte";

type CloneModelOptions = {
  host: string;
  client: QueryClient;
  parent: () => string;
  user: () => string | undefined;
  oncloned: (path: string) => void;
  /** Called at once when a clone starts and when it ends in any way, so the dialog can lock Close. */
  onbusy?: (busy: boolean) => void;
};

/**
 * The state and rules of the clone panel. ClonePanel only draws this.
 * It must run inside a component or an $effect.root, because it makes queries and effects. The host is read once;
 * `parent` and `user` are read when they are needed.
 */
export class CloneModel {
  /** The repo that the user picked. */
  repo = $state("");
  readonly #repos: RepoList;
  readonly #run: CloneRun;
  readonly #signIn: GitHubSignIn;

  constructor(opts: CloneModelOptions) {
    this.#repos = new RepoList(opts);
    this.#run = new CloneRun(opts);
    this.#signIn = new GitHubSignIn(opts);
  }

  get query() {
    return this.#repos.query;
  }

  set query(value: string) {
    this.#repos.query = value;
  }

  get cloning() {
    return this.#run.cloning;
  }

  get cloneError() {
    return this.#run.error;
  }

  get login() {
    return this.#signIn.login;
  }

  get loginError() {
    return this.#signIn.loginError;
  }

  get signingIn() {
    return this.#signIn.signingIn;
  }

  get needLogin() {
    return this.#repos.needLogin;
  }

  get listError() {
    return this.#repos.listError;
  }

  get listLoading() {
    return this.#repos.listLoading;
  }

  /** The repo groups that match the search field. */
  get shown() {
    return this.#repos.shown;
  }

  pick(name: string) {
    this.repo = name;
  }

  clone() {
    return this.#run.start(this.repo);
  }

  signIn() {
    return this.#signIn.start();
  }

  /** The component calls this from onDestroy, so the dialog does not stay locked after the panel goes. */
  destroy() {
    this.#run.destroy();
  }
}

export const createCloneModel = (opts: CloneModelOptions) => new CloneModel(opts);
