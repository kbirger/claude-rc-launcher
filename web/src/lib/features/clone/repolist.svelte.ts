import { createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { reposQuery } from "./queries";
import { filterGroups } from "./repofilter";

type RepoListOptions = { host: string; client: QueryClient; user: () => string | undefined };

const createReposQuery = (opts: RepoListOptions) =>
  createQuery(
    () => reposQuery(opts.host, opts.user()),
    () => opts.client,
  );

/**
 * The repos of the signed-in GitHub user, and the search field that filters them. It must run inside a component or an
 * $effect.root, because it makes a query.
 */
export class RepoList {
  /** The text of the search field. */
  query = $state("");
  readonly #reposQuery: ReturnType<typeof createReposQuery>;
  /** The node says that the GitHub sign-in is missing (a 409 with a code). */
  readonly needLogin = $derived(this.#needsLogin());
  readonly listError = $derived(this.#errorText());
  readonly listLoading = $derived(this.#isPending());
  /** The repo groups that match the search field. */
  readonly shown = $derived(filterGroups(this.#groups(), this.query));

  constructor(opts: RepoListOptions) {
    this.#reposQuery = createReposQuery(opts);
  }

  #isPending(): boolean {
    return this.#reposQuery.isPending;
  }

  #groups() {
    return this.#reposQuery.data?.groups ?? [];
  }

  #needsLogin(): boolean {
    const { error } = this.#reposQuery;
    return error instanceof ApiError && error.status === 409 && error.body?.code === "github-login-required";
  }

  #errorText(): string {
    if (!this.#reposQuery.isError || this.needLogin) return "";
    const { error } = this.#reposQuery;
    return error instanceof ApiError ? error.message : "Failed to load repos";
  }
}
