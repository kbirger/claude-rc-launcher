import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { hostsQuery } from "../hosts";
import type { Ask } from "../../shared/ui/ConfirmDialog.svelte";
import {
  isMaintenanceAnswer,
  type Grant,
  type MaintenanceAction,
  type MaintenanceAnswer,
  type RetireResult,
  type Target,
} from "./api";
import { deleteTargetMutation, patchTargetMutation, reinstallTargetMutation } from "./mutations";
import { grantsQuery, statusQuery, targetsQuery } from "./queries";
import { isMaintenanceRefusal } from "./refusals";
import { retireNotice } from "./retirenotice";

export const MAINTENANCE_ACTIONS: Record<MaintenanceAction, string> = {
  sources: "change the nodes",
  uninstall: "retire",
  install: "put the key line back",
};
const ENDED: Record<string, string> = {
  denied: "was denied",
  expired: "ran out of time",
  revoked: "was revoked",
};

/** True for an external target with a provisioner: its changes go through a request that the owner approves. */
export const hasProvisioner = (target: Target) =>
  target.managedHost === undefined && target.provisionerFingerprint !== undefined;

/** The open maintenance request of a target: it waits for the approval, or its run is in progress. */
export const pendingMaintenance = (grants: Grant[], target: Target) =>
  grants.find(
    (grant) =>
      grant.targetId === target.id &&
      grant.maintenance !== undefined &&
      (grant.state === "pending" || grant.state === "active"),
  );

/** Only a disabled target with a provisioner can be left over from a retire. */
const canBeStuck = (target: Target) => hasProvisioner(target) && target.state === "disabled";

/**
 * A retire that ended without a retire: the target stays disabled with both keys. Only the newest grant of the target
 * counts, of any kind: a later grant of any kind means that the owner has moved on.
 */
export function stuckRetire(grants: Grant[], target: Target): Grant | undefined {
  if (!canBeStuck(target) || pendingMaintenance(grants, target)) return undefined;
  const newest = grants
    .filter((grant) => grant.targetId === target.id)
    .sort((left, right) => right.requestedAt - left.requestedAt)[0];
  return newest?.state === "ended" && newest.maintenance?.action === "uninstall" ? newest : undefined;
}

export const stuckText = (grant: Grant) =>
  `The request to retire this target ${ENDED[grant.endReason ?? ""] ?? "ended"}. Nothing was removed from the machine. The target is disabled and keeps its keys.`;

// A target with a provisioner answers with a request: nothing has changed yet.
export const waitingNotice = (target: Target, action: MaintenanceAction) =>
  `The request to ${MAINTENANCE_ACTIONS[action]} for ${target.id} waits for your approval. Nothing has changed yet. Tap Approve on the card of ${target.id}, or find the request in the list of access requests.`;

const createQueries = (client: QueryClient) => ({
  targets: createQuery(
    () => targetsQuery(),
    () => client,
  ),
  hosts: createQuery(
    () => hostsQuery(),
    () => client,
  ),
  status: createQuery(
    () => statusQuery(),
    () => client,
  ),
  grants: createQuery(
    () => grantsQuery(),
    () => client,
  ),
});

const createMutations = (client: QueryClient) => ({
  patch: createMutation(
    () => patchTargetMutation(client),
    () => client,
  ),
  retire: createMutation(
    () => deleteTargetMutation(client),
    () => client,
  ),
  reinstall: createMutation(
    () => reinstallTargetMutation(client),
    () => client,
  ),
});

const RETIRE_BODY_WITH_PROVISIONER =
  "You approve the retire with your passkey or passphrase. Then the hub removes the key lines from the machine, ends the grants and deletes the target and its keys. Until you approve, the target is disabled and nothing is removed. To use the target again, add it as a new target.";
const RETIRE_BODY_PLAIN =
  "The hub ends the grants of this target and deletes the target and its key. For a managed target, the hub also tries to remove the key line from the machine. To use the target again, add it as a new target.";

/**
 * The state and the actions of the list of targets. TargetList only draws this. It must run inside a component or an
 * $effect.root, because it makes queries. A key is never rotated here: to rotate, the owner retires the target and adds
 * it again. A target with a provisioner changes through a request that the owner approves: the retire and the reinstall
 * only ask. A retire that was denied, that expired or that ended before it ran leaves the target disabled with both
 * keys: the list then offers a new retire and a retire without cleanup.
 */
export class TargetListModel {
  readonly #queries: ReturnType<typeof createQueries>;
  readonly #mutations: ReturnType<typeof createMutations>;
  ask = $state<Ask | null>(null);
  #problem = $state("");
  #notice = $state("");
  // The id of the target whose nodes the owner edits now.
  #editing = $state<string | null>(null);
  // The text of the hub when it refused the retire request, by target id. The owner can still retire without cleanup.
  readonly #refused = $state<Record<string, string>>({});
  // The node that runs the maintenance, as the hub names it.
  readonly #runner = $derived(this.#findRunner());

  constructor(opts: { client: QueryClient }) {
    this.#queries = createQueries(opts.client);
    this.#mutations = createMutations(opts.client);
  }

  /** The query of the targets. The list reads its data, error and pending state. */
  get targets() {
    return this.#queries.targets;
  }

  get hosts() {
    return this.#queries.hosts.data;
  }

  /** The nodes of the status, for the node editor. */
  get nodes() {
    return this.#queries.status.data?.nodes;
  }

  get problem() {
    return this.#problem;
  }

  get notice() {
    return this.#notice;
  }

  get editing() {
    return this.#editing;
  }

  /** True while a reinstall request is on its way. */
  get reinstalling() {
    return this.#mutations.reinstall.isPending;
  }

  /** The id of the node that runs the maintenance. */
  get runnerId() {
    return this.#queries.status.data?.maintenanceNode ?? "local";
  }

  /** True when access is off for the node that runs the maintenance. */
  get runnerOff() {
    return this.#runner?.enabled === false;
  }

  pendingOf = (target: Target) => pendingMaintenance(this.#queries.grants.data ?? [], target);

  stuckRetireOf = (target: Target) => stuckRetire(this.#queries.grants.data ?? [], target);

  refusedOf = (target: Target): string | undefined => this.#refused[target.id];

  /** The provisioner line allows the source address of the maintenance node as it was at the install. */
  staleSource = (target: Target) => {
    const runner = this.#runner;
    return (
      hasProvisioner(target) &&
      runner !== undefined &&
      (!runner.enabled || runner.sourceAddress !== target.provisionerSource)
    );
  };

  dismissNotice = () => {
    this.#notice = "";
  };

  edit = (id: string | null) => {
    this.#editing = id;
  };

  setState = (target: Target, state: "disabled" | "draft") =>
    this.#run(() => this.#mutations.patch.mutateAsync({ id: target.id, state }));

  askRetire = (target: Target) => {
    this.ask = {
      title: `Retire ${target.id}?`,
      body: hasProvisioner(target) ? RETIRE_BODY_WITH_PROVISIONER : RETIRE_BODY_PLAIN,
      label: "Retire",
      destructive: true,
      run: () => void this.#run(() => this.#retire(target)),
    };
  };

  askRetireWithoutCleanup = (target: Target) => {
    this.ask = {
      title: `Retire ${target.id} without cleanup?`,
      body: `The hub deletes the target and both keys now. It does not remove anything from the machine. You must remove the lines that end with claude-rc:${target.id} and claude-rc-provisioner:${target.id} yourself.`,
      label: "Retire without cleanup",
      destructive: true,
      run: () =>
        void this.#run(async () =>
          this.#handleRetire(target, await this.#mutations.retire.mutateAsync({ id: target.id, cleanup: "none" })),
        ),
    };
  };

  reinstall = (target: Target) =>
    this.#run(async () => {
      await this.#mutations.reinstall.mutateAsync(target.id);
      this.#notice = waitingNotice(target, "install");
    });

  #findRunner() {
    return this.#queries.status.data?.nodes.find((node) => node.host === this.runnerId);
  }

  async #run(action: () => Promise<unknown>) {
    this.#problem = "";
    this.#notice = "";

    try {
      await action();
    } catch (error) {
      this.#problem = error instanceof Error ? error.message : "The change failed.";
    }
  }

  #handleRetire(target: Target, answer: RetireResult | MaintenanceAnswer) {
    delete this.#refused[target.id];
    this.#notice = isMaintenanceAnswer(answer) ? waitingNotice(target, "uninstall") : retireNotice(answer);
  }

  async #retire(target: Target) {
    try {
      this.#handleRetire(target, await this.#mutations.retire.mutateAsync({ id: target.id }));
    } catch (error) {
      // The hub refused to make the request because the maintenance path does not work: the owner needs a way
      // out. Every other error (a request that waits, a 403, a failure) is shown as it is.
      if (!hasProvisioner(target) || !isMaintenanceRefusal(error)) throw error;
      this.#refused[target.id] = error instanceof Error ? error.message : "The hub refused the retire.";
    }
  }
}

export const createTargetListModel = (opts: { client: QueryClient }) => new TargetListModel(opts);
