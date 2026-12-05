import { createQuery, type QueryClient } from "@tanstack/svelte-query";
import type { UsersInfo } from "./api";
import { usersQuery } from "./queries";

const createUsersQuery = (host: string, client: QueryClient) =>
  createQuery(
    () => usersQuery(host),
    () => client,
  );

/**
 * The user that the New dialog starts the instance as. A person who cannot name a user gets no selector, and no
 * request names one: the hub lets only an admin do that. An older node without /users fails the query: then there is
 * no selector. It must run inside a component or an $effect.root, because it makes a query.
 */
export class UserChoice {
  #pick = $state<string | undefined>();
  readonly #usersQuery: ReturnType<typeof createUsersQuery>;
  readonly #canChoose: () => boolean;
  /** The users that can be picked, or null when there is no selector. */
  readonly info = $derived(this.#selectable());
  readonly user = $derived(this.#pick ?? this.info?.default ?? "");
  /** Only pass a user when the selector is shown. */
  readonly chosen = $derived(this.info ? this.user : undefined);

  constructor(host: string, client: QueryClient, initial: string | undefined, canChoose: () => boolean) {
    this.#usersQuery = createUsersQuery(host, client);
    this.#pick = initial;
    this.#canChoose = canChoose;
  }

  #selectable(): UsersInfo | null {
    const answer = this.#usersQuery.data;
    return answer?.selectable && this.#canChoose() ? answer : null;
  }

  /** True until the users answer is in. */
  get pending(): boolean {
    return this.#usersQuery.isPending;
  }

  /** Picks a user. Nothing picked (`undefined`) means the default user. */
  choose(user: string | undefined) {
    this.#pick = user;
  }
}
