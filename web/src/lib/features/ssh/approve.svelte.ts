import { untrack } from "svelte";
import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { ApiError } from "../../shared/http";
import { hostsQuery } from "../hosts";
import {
  getSalt,
  listGrants,
  type ApprovedGrant,
  type Grant,
  type Maintenance,
  type SshStatus,
  type Unlock,
} from "./api";
import { hostLabel } from "./hostlabel";
import { approveGrantMutation } from "./mutations";
import { retireNotice } from "./retirenotice";
import { targetsQuery } from "./queries";
import { makeUnlock } from "./unlock";

const ENDED_EARLY = "the grant ended before the run started";

/** A list of addresses or ids as text, or "none". */
export const listText = (items: string[]) => (items.length ? items.join(", ") : "none");

/** The first line of the warning of a maintenance request. */
export function maintenanceHeadline(maintenance: Maintenance, id: string, router: boolean): string {
  if (maintenance.action === "uninstall") return `This removes the key line on ${id}.`;
  if (router && maintenance.action === "sources") return `This changes the list of the router script on ${id}.`;
  return `This changes the key line on ${id}.`;
}

const createTargetsQuery = (client: QueryClient) =>
  createQuery(
    () => targetsQuery(),
    () => client,
  );
const createHostsQuery = (client: QueryClient) =>
  createQuery(
    () => hostsQuery(),
    () => client,
  );
const createApproveMutation = (client: QueryClient) =>
  createMutation(
    () => approveGrantMutation(client),
    () => client,
  );

const validMinutes = (count: number | null): boolean =>
  count !== null && Number.isInteger(count) && count >= 1 && count <= 480;

type ApproveOptions = {
  client: QueryClient;
  grant: Grant;
  /** The last status that loaded. A failed refetch keeps it. */
  status: () => SshStatus;
  onclose: () => void;
};

/** Why a run failed. An empty detail says nothing: the text of the error does. */
const failureReason = (detail: string | undefined, error: unknown): string =>
  detail || (error instanceof Error ? error.message : "") || "The run gave no detail.";

/**
 * The state of the sheet where the owner reads one request and approves it. ApproveSheet only draws this. It must run
 * inside a component or an $effect.root. It reads `grant` once, so a refetch of the list that changes or drops the
 * grant never changes the sheet: mount a fresh one for each grant. Approval needs a new unlock: a secret (a passphrase,
 * a PRF output) lives in a local variable of one call, and the passphrase field is cleared when the call ends,
 * whatever the answer.
 */
export class ApproveModel {
  readonly #opts: ApproveOptions;
  readonly #targets: ReturnType<typeof createTargetsQuery>;
  readonly #hosts: ReturnType<typeof createHostsQuery>;
  readonly #approve: ReturnType<typeof createApproveMutation>;
  /** The maintenance work of the request, or undefined for the request of a session. */
  readonly work: Maintenance | undefined;
  /** True when the addresses of a change of nodes stay the same. */
  readonly sameAddresses: boolean;
  // After a failed run the grant has ended, so a second approve can only give 409.
  #finished = $state(false);
  // The text after a retire: the run is done and the target is gone, whatever the run gave.
  #notice = $state("");
  // A number input binds a number, or null while the field is empty.
  minutes = $state<number | null>(null);
  passphrase = $state("");
  #busy = $state(false);
  #problem = $state("");
  readonly target = $derived(this.#findTarget());
  // A Dropbear router has no address limit on the key line (Dropbear has no `from=`), so the address texts are false.
  readonly router = $derived(this.target?.systemType === "dropbear");

  constructor(opts: ApproveOptions) {
    this.#opts = opts;
    this.#targets = createTargetsQuery(opts.client);
    this.#hosts = createHostsQuery(opts.client);
    this.#approve = createApproveMutation(opts.client);
    const work = opts.grant.maintenance;
    this.work = work;
    this.sameAddresses = work?.action === "sources" && listText(work.fromSources) === listText(work.toSources ?? []);
    this.minutes = untrack(() => opts.grant.minutes);
  }

  get finished() {
    return this.#finished;
  }

  get notice() {
    return this.#notice;
  }

  get busy() {
    return this.#busy;
  }

  get problem() {
    return this.#problem;
  }

  /** The node ids as names, or "none". */
  nodeNames = (ids: string[]) => (ids.length ? ids.map((id) => this.hostName(id)).join(", ") : "none");

  /** The name of a node. */
  hostName = (id: string) => hostLabel(id, this.#hosts.data);

  async submit() {
    const count = this.minutes;
    this.#problem = "";

    if (!this.work && !validMinutes(count)) {
      this.#problem = "The minutes must be a whole number from 1 to 480.";
      return;
    }

    this.#busy = true;

    try {
      this.#finish(await this.#send(count));
    } catch (error) {
      await this.#fail(error);
    } finally {
      this.#approve.reset();
      this.#busy = false;
    }
  }

  #findTarget() {
    return this.#targets.data?.find((item) => item.id === this.#opts.grant.targetId);
  }

  #send(count: number | null) {
    const { grant } = this.#opts;
    const minutes = this.work || count === null ? {} : { minutes: count };
    return this.#withUnlock((unlock) => this.#approve.mutateAsync({ id: grant.id, unlock, ...minutes }));
  }

  async #withUnlock<T>(use: (unlock: Unlock) => Promise<T>): Promise<T> {
    try {
      const salt = () => getSalt(this.#opts.grant.targetId, this.work ? "provisioner" : "main");
      return await use(await makeUnlock(this.#opts.status(), this.passphrase, salt));
    } finally {
      this.passphrase = "";
    }
  }

  #finish(done: ApprovedGrant) {
    // An uninstall always retires once it was approved. The notice tells what happened to the lines on the machine.
    if (done.retired) {
      this.#notice = retireNotice(done.retired);
      this.#finished = true;
      return;
    }

    // A maintenance run that failed ends the grant, and the hub still answers 200. The owner must read why.
    if (done.maintenance?.result === "failed") {
      this.#problem = `The change failed. ${done.maintenance.detail || "The run gave no detail."}`;
      this.#finished = true;
      return;
    }

    this.#opts.onclose();
  }

  async #fail(error: unknown) {
    this.#problem = error instanceof Error ? error.message : "The approval failed.";

    // The grant ended before the run started: nothing ran, and a second approve can only give 409.
    if (error instanceof ApiError && error.status === 409 && error.message.startsWith(ENDED_EARLY)) {
      this.#problem = `${this.#problem.charAt(0).toUpperCase()}${this.#problem.slice(1)}`;
      this.#finished = true;
    }

    if (this.work) await this.#readFailedRun(error);
  }

  // The hub answers an error with a text only. The record of the grant holds the result and the detail.
  async #readFailedRun(error: unknown) {
    try {
      const found = (await listGrants()).find((item) => item.id === this.#opts.grant.id)?.maintenance;
      if (found?.result !== "failed") return;
      this.#problem = `The change failed. ${failureReason(found.detail, error)}`;
      this.#finished = true;
    } catch {
      /* keep the error text */
    }
  }
}

export const createApproveModel = (opts: ApproveOptions) => new ApproveModel(opts);
