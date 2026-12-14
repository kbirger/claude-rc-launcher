import { untrack } from "svelte";
import { createQuery, type QueryClient } from "@tanstack/svelte-query";
import type { Grant } from "./api";
import { grantsQuery, statusQuery } from "./queries";
import { browserStorage, createSectionsModel } from "./sections.svelte";

/** The sheet that the SSH page shows over the list: the wizard, the provisioner key card or the approval sheet. */
export type PageSheet =
  { kind: "wizard"; id?: string } | { kind: "provisioner"; id: string } | { kind: "approve"; grant: Grant } | null;

/** The pending maintenance request of a target, if there is one. Its link opens the approval and not the wizard. */
export const waitingMaintenance = (grants: Grant[] | undefined, targetId: string) =>
  grants?.find((grant) => grant.targetId === targetId && grant.maintenance && grant.state === "pending");

type SshPageOptions = {
  client: QueryClient;
  target: () => string | null;
  provisioner: () => boolean;
  onclose: () => void;
  storage?: Pick<Storage, "getItem" | "setItem">;
};

const createStatusQuery = (client: QueryClient) =>
  createQuery(
    () => statusQuery(),
    () => client,
  );
const createGrantsQuery = (client: QueryClient) =>
  createQuery(
    () => grantsQuery(),
    () => client,
  );

/**
 * The state of the SSH page: which sheet is open, and the counts of the status. SshPage only draws this.
 * It must run inside a component or an $effect.root, because it makes queries.
 *
 * `target` is the id of the `?target=` link of a draft target: the wizard opens on it. If the target has a pending
 * maintenance request, the link of the command line asks for its approval, so the approval sheet opens instead. With
 * `provisioner` (the link `?target=<id>&provisioner=1`), the card that makes the provisioner key opens. `onclose` lets
 * the route drop the parameters, so that the same link opens it again.
 *
 * The page groups its content in accordion sections. A link to a target opens
 * Targets, because the target card holds the wizard state, the provisioner key and the waiting maintenance request.
 * `storage` holds the open sections. It defaults to the localStorage of the browser.
 */
export class SshPageModel {
  readonly #opts: SshPageOptions;
  /** The status query. The page reads its data, error and pending state. */
  readonly status: ReturnType<typeof createStatusQuery>;
  readonly #grants: ReturnType<typeof createGrantsQuery>;
  /** Which accordion sections are open. */
  readonly sections: ReturnType<typeof createSectionsModel>;
  // Flips once, when the first answer (or error) of the grants comes. A refetch never changes it.
  readonly #grantsReady = $derived(this.#answered());
  // The sheet that the link asks for. It is worked out again only when the link changes, or once when the grants first
  // load: a refetch of the grants never opens, closes or swaps a sheet.
  readonly #linked = $derived(this.#linkedSheet());
  // The open sheet. It follows the link, and the buttons of the page write over it. The sheets are outside the branches
  // of the status, so that a failed refetch of the status cannot unmount them. The approval sheet holds the grant as it
  // was when the owner opened it.
  #sheet = $derived<PageSheet>(this.#linked);
  // True while the setup form holds the recovery code. It wins over every other branch (a failed or a set-up status
  // included): the hub shows the code once, so the form must stay mounted until Finish.
  holding = $state(false);
  // The recovery flow holds the recovery code, so a failed refetch must not drop it.
  #recovering = $state(false);
  // Count each target once: a target with two keys to re-lock is one target.
  readonly pending = $derived(this.#pendingTargets());
  readonly nodeCount = $derived(this.#countNodes());
  /** The unlock slots of a hub on the vault. */
  readonly slotCount = $derived(this.#countSlots());

  constructor(opts: SshPageOptions) {
    this.#opts = opts;
    this.status = createStatusQuery(opts.client);
    this.#grants = createGrantsQuery(opts.client);
    this.sections = createSectionsModel({
      storage: "storage" in opts ? opts.storage : browserStorage(),
      needs: () => {
        const id = opts.target();
        return [{ section: "targets", token: id ? `${id}${opts.provisioner() ? "/provisioner" : ""}` : "" }];
      },
    });
  }

  get sheet() {
    return this.#sheet;
  }

  get recovering() {
    return this.#recovering;
  }

  /** True while a sheet or the recovery flow is open: the passkey check then waits. */
  get busy() {
    return this.#recovering || this.#sheet !== null;
  }

  addTarget = () => {
    this.#sheet = { kind: "wizard" };
  };

  approve = (grant: Grant) => {
    this.#sheet = { kind: "approve", grant };
  };

  recover = () => {
    this.#recovering = true;
  };

  closeRecovery = () => {
    this.#recovering = false;
  };

  /** Closes the wizard, the provisioner card or the approval sheet, and tells the route. */
  closeSheet = () => {
    this.#sheet = null;
    this.#opts.onclose();
  };

  #answered(): boolean {
    return !this.#grants.isPending;
  }

  // A link without a provisioner waits for the grants, to choose between the wizard and the approval sheet.
  #linkedSheet(): PageSheet {
    const id = this.#opts.target();
    if (!id) return null;
    if (this.#opts.provisioner()) return { kind: "provisioner", id };
    if (!this.#grantsReady) return null;
    const waiting = waitingMaintenance(
      untrack(() => this.#grants.data),
      id,
    );
    return waiting ? { kind: "approve", grant: waiting } : { kind: "wizard", id };
  }

  #pendingTargets(): string[] {
    const data = this.status.data;
    const ids = [...(data?.pendingRewrap ?? []), ...(data?.pendingProvisionerRewrap ?? [])];
    return ids.filter((id, index) => ids.indexOf(id) === index);
  }

  #countSlots(): number {
    return this.status.data?.slots?.length ?? 0;
  }

  #countNodes(): number {
    return this.status.data?.nodes.length ?? 0;
  }
}

export const createSshPageModel = (opts: SshPageOptions) => new SshPageModel(opts);
