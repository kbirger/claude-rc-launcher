import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import type { DirListing } from "./api";
import { breadcrumbs } from "./crumbs";
import { browseQuery, mkdirMutation } from "./queries";

type BrowserOptions = {
  host: string;
  client: QueryClient;
  /** The folder to open at first. Nothing opens the roots. */
  path: string | undefined;
  /** The user that the listing is for. */
  user: () => string | undefined;
  /** True until the users answer is in, so the first listing is for the user that a start would use. */
  waiting: () => boolean;
};

const createBrowseQuery = (opts: BrowserOptions, path: () => string | undefined) =>
  createQuery(
    () => ({ ...browseQuery(opts.host, path(), opts.user()), enabled: !opts.waiting() }),
    () => opts.client,
  );

const createMkdirMutation = (opts: BrowserOptions) =>
  createMutation(
    () => mkdirMutation(opts.host, opts.client),
    () => opts.client,
  );

const messageOf = (error: unknown, fallback: string) => (error instanceof ApiError ? error.message : fallback);

/**
 * The folder list of the New dialog: the folder that is open, its listing and the creation of a folder in it.
 * It must run inside a component or an $effect.root, because it makes a query and a mutation.
 */
export class FolderBrowser {
  #path = $state<string | undefined>();
  readonly #opts: BrowserOptions;
  readonly #browseQuery: ReturnType<typeof createBrowseQuery>;
  readonly #mkdir: ReturnType<typeof createMkdirMutation>;
  readonly listing = $derived(this.#loadedListing());
  readonly atTop = $derived(!this.listing || this.listing.path === "");
  readonly crumbs = $derived(this.listing ? breadcrumbs(this.listing.path) : []);
  readonly error = $derived(this.#errorText());

  constructor(opts: BrowserOptions) {
    this.#opts = opts;
    this.#path = opts.path;
    this.#browseQuery = createBrowseQuery(opts, () => this.#path);
    this.#mkdir = createMkdirMutation(opts);
  }

  get path(): string | undefined {
    return this.#path;
  }

  get mkdirPending(): boolean {
    return this.#mkdir.isPending;
  }

  /** Opens a folder (nothing opens the roots) and forgets the error of a folder that was not made. */
  go(target?: string) {
    this.#path = target;
    this.#mkdir.reset();
  }

  /** Makes a folder in the open one. `onCreated` hears the path of the new folder. Nothing happens in the roots. */
  createFolder(name: string, onCreated: (path: string) => void) {
    const parent = this.listing;
    if (!parent || !name) return;
    this.#mkdir.mutate(
      { parent: parent.path, name, user: this.#opts.user() },
      { onSuccess: (data) => onCreated(data.path) },
    );
  }

  /** Lists a folder for a user, and puts the answer in the cache. */
  load(path: string, user: string | undefined): Promise<DirListing> {
    return this.#opts.client.fetchQuery(browseQuery(this.#opts.host, path, user));
  }

  #loadedListing(): DirListing | null {
    return this.#browseQuery.data ?? null;
  }

  #errorText(): string {
    if (this.#browseQuery.isError) return messageOf(this.#browseQuery.error, "Failed to browse");
    if (this.#mkdir.isError) return messageOf(this.#mkdir.error, "Failed to create folder");
    return "";
  }
}
