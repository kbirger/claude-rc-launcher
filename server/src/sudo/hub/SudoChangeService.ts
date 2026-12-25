import { randomBytes } from "node:crypto";
import type { HostClient, HubBus } from "../../hosts";
import type { PushMessage } from "../../push";
import { logToken } from "../../roles";
import { systemTimers } from "../../shared/timers";
import type { Timers } from "../../shared/timers";
import { CATCH_UP_BY, missingDevices } from "./catchUp";
import {
  canonicalChange,
  deviceId,
  fingerprint,
  MAX_CHANGE_BYTES,
  MAX_CHANGE_LIFE_SECONDS,
  publicKeyOf,
  sendableText,
} from "./change";
import type { AddedDevice, ChangeOp, ChangeRequest, DeviceKey, RemovedDevice } from "./change";
import { ChangeDelivery } from "./ChangeDelivery";
import { ChangeTicketCheck } from "./ChangeTicketCheck";
import { pinnedDevices, publicChange } from "./changeView";
import type { DeviceOverview } from "./changeView";
import { changeCloseMessage, changeMessage } from "./notify";
import { SignerCache } from "./SignerCache";
import type { SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice, NodeChangeState, SudoDeviceStore } from "./SudoDeviceStore";
import { isTicketForm, NOT_A_TICKET, ticketNonce } from "./ticket";

// Hub service for device changes: add or remove one sudo device on every node with sudo (spec decisions 6, 7, 10).
// The hub makes the version 3 request, gets it approved (authentik's page through SudoService, or a trusted device),
// and carries the ticket to each node until the change ends. The hub never decides trust: each node's helper checks
// the ticket, its own name in the node list, and the order of changes of a device.

/** A refusal of a change that the caller made. The message is for the owner. */
export class ChangeRefused extends Error {
  override name = "ChangeRefused";

  /** `conflict`: the state of the nodes refuses the change, not the input (it would leave a node with no signer). */
  constructor(
    message: string,
    readonly conflict = false,
  ) {
    super(message);
  }
}

export type ApproveResult = { ok: true } | { ok: false; error: string };

/** The approval entry of a change for authentik's page: SudoService takes it. */
export interface ChangeApproval {
  id: string;
  nonce: string;
  /** The end of the change, in seconds. */
  exp: number;
}

export interface SudoChangeDeps {
  store: Pick<
    SudoDeviceStore,
    | "load"
    | "devices"
    | "changes"
    | "change"
    | "saveChange"
    | "saveDevice"
    | "removeDevice"
    | "signers"
    | "saveSigners"
    | "declined"
    | "saveDeclined"
  >;
  /** The client of a host: the in-process one for `local`. `undefined` when the host is not known. */
  client: (hostId: string) => HostClient | undefined;
  /** Every host id of the hub, `local` included. */
  hostIds: () => string[];
  /** The authentik path of the approvals. `endChange` ends the entry of a change that ended here, with the reason. */
  approvals: { addChange(entry: ChangeApproval): void; endChange(id: string, reason: string): void };
  audit: (line: string) => void;
  /** Sends a push to the owner's devices. Without it, a change has no notification. */
  push?: (message: PushMessage) => unknown;
  /** The display name of a host id, for the push. Without it, the push names the nodes by their node names. */
  hostName?: (hostId: string) => string;
  now?: () => number;
  timers?: Timers;
  newId?: () => string;
  /** 16 random bytes in base64url. */
  random?: () => string;
}

/** The public key as a caller sends it: the service checks every member. */
export interface KeyInput {
  crv?: unknown;
  kty?: unknown;
  x?: unknown;
  y?: unknown;
}

export interface AddInput {
  name: string;
  approver: string;
  key: KeyInput;
}

export const UNKNOWN_CHANGE = "unknown or finished change";
/** An approval for an id that the hub has no change of. */
export const NO_SUCH_CHANGE = "unknown change";
/** The refusals of a begin that are about the state of the hub, not about the input. */
export const CHANGE_WAITS = "a change of this device waits for approval";
export const NO_SUDO_NODES = "no node has sudo set up";
export const NOT_FOR_THIS_CHANGE = "the ticket is not for this change";
export const NOT_ENROLLED = "the hub has not added this device";
export const NOTHING_MISSING = "no node that can approve it misses this device";
const UNSENDABLE = "the name has a character that cannot be sent";
const KID_FORM = /^d-[0-9a-f]{16}$/;
/** How often the hub retries the waiting nodes and ends the changes that are over. */
const RETRY_MS = 60_000;

/** True when a coordinate is 32 bytes in strict base64url without padding. */
function isCoordinate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = Buffer.from(value, "base64url");

  return bytes.length === 32 && bytes.toString("base64url") === value;
}

/** The key as a P-256 JWK with only its four members. The helper checks that the point is on the curve. */
function checkedKey(key: KeyInput): DeviceKey {
  if (key.crv !== "P-256" || key.kty !== "EC" || !isCoordinate(key.x) || !isCoordinate(key.y))
    throw new ChangeRefused("the key is not a P-256 public key");

  return publicKeyOf(key as DeviceKey);
}

function checkText(label: string, value: string): void {
  if (value === "") throw new ChangeRefused(`the ${label} is empty`);
  if (!sendableText(value)) throw new ChangeRefused(UNSENDABLE);
}

const isWaiting = (state: NodeChangeState | undefined) => state === "waiting";
const isTaken = (state: NodeChangeState) => state === "applied" || state === "already";

/** True when an answer of a node replaces its state: a waiting node takes any answer, an expired one a late success. */
function replaces(current: NodeChangeState | undefined, next: NodeChangeState): boolean {
  return isWaiting(current) || (current === "expired" && isTaken(next));
}

function waitingHosts(record: ChangeRecord): string[] {
  return Object.entries(record.perNode).flatMap(([hostId, state]) => (isWaiting(state) ? [hostId] : []));
}

/** True when `kid` is the only signer of the node, as the node last reported: no authentik, no other device id. */
function isOnlySigner(summary: SignerSummary | null, kid: string): summary is SignerSummary {
  if (!summary || summary.authentik || !summary.kids) return false;

  return summary.kids.length > 0 && summary.kids.every((each) => each === kid);
}

function stateText(state: NodeChangeState): string {
  return typeof state === "string" ? state : `refused:${state.refused}`;
}

export class SudoChangeService {
  private readonly cache: SignerCache;
  private readonly delivery: ChangeDelivery;
  private readonly ticketCheck: ChangeTicketCheck;
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly newId: () => string;
  private readonly random: () => string;
  private timer: unknown;
  private stopped = true;
  /** True once `start()` has read the store and restored the cache. */
  private ready = false;
  /** The changes whose push went out, so that their end closes the notification. */
  private readonly pushed = new Set<string>();
  private readonly gateOpener = { open: () => {} };
  private readonly gate = new Promise<void>((resolve) => {
    this.gateOpener.open = resolve;
  });

  constructor(private readonly deps: SudoChangeDeps) {
    this.now = deps.now ?? Date.now;
    this.cache = new SignerCache({
      client: deps.client,
      save: (summaries) => this.saveSigners(summaries),
      now: this.now,
    });
    this.delivery = new ChangeDelivery(deps.client);
    this.ticketCheck = new ChangeTicketCheck({
      device: (kid) => this.devices().find((device) => device.kid === kid),
      summary: (hostId) => this.cache.signers()[hostId],
    });
    this.timers = deps.timers ?? systemTimers;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.random = deps.random ?? (() => randomBytes(16).toString("base64url"));
  }

  /** Reads the store, gives the pending changes to authentik's path again, asks the hosts and starts the retries. */
  async start(): Promise<void> {
    this.stopped = false;

    try {
      await this.deps.store.load();
      await this.cache.restore(this.deps.store.signers(), this.deps.hostIds());
      this.registerPending();
    } catch (error) {
      this.note(`store failed=${logToken(String(error))}`);
    }

    // Also after a failed load: the host events that waited run now.
    this.markReady();
    await this.refreshSigners();
    await this.autoCatchUp();
    this.schedule();
  }

  /** Opens the gate of the host events. Called once `start()` has read the store and restored the cache. */
  private markReady(): void {
    this.ready = true;
    this.gateOpener.open();
  }

  /**
   * Runs the work of a host event once `start()` has loaded the store, so that no save comes before the load and no
   * restore overwrites the work. After the start it runs at once, in the same turn.
   */
  private afterStart(work: () => Promise<void> | void): Promise<void> {
    if (this.ready) return Promise.resolve(work());

    return this.gate.then(work);
  }

  stop(): void {
    this.stopped = true;
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** On `host.online`, asks the host for its signers and delivers what waits for it. The result ends the subscriptions. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    const offs = [
      bus.subscribe("host.online", ({ host }) => {
        this.afterStart(() => this.onHostOnline(host)).catch((error: unknown) => {
          this.note(`host online host=${logToken(host)} failed=${logToken(String(error))}`);
        });
      }),
      bus.subscribe("host.removed", ({ host }) => {
        this.afterStart(() => this.cache.forget(host)).catch((error: unknown) => {
          this.note(`host removed host=${logToken(host)} failed=${logToken(String(error))}`);
        });
      }),
    ];

    return () => {
      for (const off of offs) off();
    };
  }

  /** Asks every host for its signers. It never rejects. */
  refreshSigners(): Promise<void> {
    return this.cache.refresh(this.deps.hostIds());
  }

  /** The signers of each host that answered. `null`: the node has no sudo. */
  signers(): Record<string, SignerSummary | null> {
    return this.cache.signers();
  }

  /**
   * The enrolled devices. An add enters the list once it is approved and one node answered `applied` or `already`,
   * because the device is useful from then on. A removal takes the device out as soon as it is approved: the per-node
   * states of the change show how far it got.
   */
  devices(): EnrolledDevice[] {
    return this.deps.store.devices();
  }

  changes(): ChangeRecord[] {
    return this.deps.store.changes();
  }

  pending(): ChangeRecord[] {
    return this.changes().filter((record) => record.state === "pending");
  }

  /**
   * What the Sudo devices page shows: the enrolled devices, the devices that nodes report and the hub has not enrolled
   * (`pinned`), every change without its ticket, and the signers of each host (`null`: the host has no sudo; a host
   * that never answered is missing).
   */
  overview(): DeviceOverview {
    const signers = this.signers();
    const nodes: DeviceOverview["nodes"] = {};

    for (const [hostId, summary] of Object.entries(signers))
      nodes[hostId] = summary && {
        authentik: summary.authentik,
        devices: summary.devices,
        ...(summary.kids ? { kids: summary.kids } : {}),
        node: summary.node,
      };
    const devices = this.devices();
    const changes = this.changes();

    return {
      devices,
      pinned: pinnedDevices(devices, signers),
      missing: missingDevices({ devices, signers, changes }),
      changes: changes.map(publicChange),
      nodes,
    };
  }

  /**
   * Begins an add of an enrolled device for only the nodes that miss it and can approve it (`missingDevices`). The
   * owner starts it from the Sudo devices page or the phone. Throws ChangeRefused.
   */
  beginCatchUp(kid: string, by: string): Promise<ChangeRecord> {
    const device = this.devices().find((entry) => entry.kid === kid);
    if (!device) return Promise.reject(new ChangeRefused(NOT_ENROLLED));

    return this.catchUp(device, this.missingOf(kid), by);
  }

  /** The host ids that miss `kid` and can approve its add. None when no node misses it. */
  private missingOf(kid: string): string[] {
    const input = { devices: this.devices(), signers: this.signers(), changes: this.changes() };

    return missingDevices(input).find((entry) => entry.kid === kid)?.hosts ?? [];
  }

  /** Begins the add of an enrolled device for the hosts `only`. Throws ChangeRefused when there is none. */
  private catchUp(device: EnrolledDevice, only: string[], by: string): Promise<ChangeRecord> {
    if (only.length === 0) return Promise.reject(new ChangeRefused(NOTHING_MISSING));
    const { kid, name, approver, key } = device;

    return this.begin({ op: "device-add", device: { kid, name, approver, key }, createdAt: this.now(), by, only });
  }

  /**
   * Begins an add for each enrolled device that nodes miss, for the nodes where the owner has not turned such an add
   * down. Each add sends its push, and waits for the owner's approval like any other change. It never rejects.
   */
  private async autoCatchUp(): Promise<void> {
    const devices = this.devices();
    const declined = this.deps.store.declined();
    const missing = missingDevices({ devices, signers: this.signers(), changes: this.changes() });

    for (const entry of missing) {
      const device = devices.find((each) => each.kid === entry.kid);
      const turnedDown = new Set(declined[entry.kid]);
      const only = entry.hosts.filter((hostId) => !turnedDown.has(hostId));
      if (!device || only.length === 0) continue;
      await this.catchUp(device, only, CATCH_UP_BY).catch((error: unknown) => {
        this.note(`catch-up failed kid=${logToken(entry.kid)} failed=${logToken(String(error))}`);
      });
    }
  }

  /** The owner turned down a catch-up add of the hub: it is not begun again for these hosts. */
  private async rememberDeclined(record: ChangeRecord | undefined): Promise<void> {
    if (record?.by !== CATCH_UP_BY) return;

    try {
      await this.deps.store.saveDeclined(record.device.kid, Object.keys(record.hosts));
    } catch (error) {
      this.note(`declined write failed=${logToken(String(error))}`);
    }
  }

  /**
   * Begins an add of a device on every node with sudo. Throws ChangeRefused. An enrolled device can be added again: a
   * node that missed the first add gets it, and a node that has it answers `already`.
   */
  async beginAdd(input: AddInput, by: string): Promise<ChangeRecord> {
    const createdAt = this.now();
    checkText("name", input.name);
    checkText("approver", input.approver);
    const key = checkedKey(input.key);
    const device: AddedDevice = { kid: deviceId(key), name: input.name, approver: input.approver, key };

    return this.begin({ op: "device-add", device, createdAt, by });
  }

  /**
   * Begins a removal of a device from every node with sudo. Throws ChangeRefused; a `conflict` one when the cache
   * shows that the device is the last signer of every node, so that every node would refuse the removal for good.
   * When only some nodes would have no signer, the removal still begins: a lost phone must leave the other nodes, and
   * a stranded node refuses the removal itself.
   */
  beginRemove(kid: string, by: string): Promise<ChangeRecord> {
    const createdAt = this.now();
    if (!KID_FORM.test(kid)) return Promise.reject(new ChangeRefused("not a device id"));
    const stranded = this.strandedEverywhere(kid);
    if (stranded.length > 0)
      return Promise.reject(new ChangeRefused(`the removal would leave ${stranded.join(", ")} with no signer`, true));

    return this.begin({ op: "device-remove", device: { kid }, createdAt, by });
  }

  /**
   * The node names whose only signer is `kid`, when that holds for every node with sudo; else none. A node's only
   * signer is `kid` when it reported no authentik and `kid` as its only device. A node whose device ids are unknown (a
   * summary that an older hub stored) is not judged: it decides itself, so the removal begins.
   */
  private strandedEverywhere(kid: string): string[] {
    const targets = Object.values(this.cache.signers()).filter((summary) => summary !== null);
    const stranded = targets.flatMap((summary) => (isOnlySigner(summary, kid) ? [summary.node] : []));

    return stranded.length === targets.length ? stranded : [];
  }

  /**
   * A signer approved a pending change: the ticket is stored and goes to every node. The hub checks the form of the
   * ticket and that its `nonce` is the request of this change; the nodes check the signature. A finished change, a
   * second approval or a ticket of another request is refused and changes nothing. The delivery runs on its own.
   * A `device` ticket also needs a key that the hub or a target node knows (`ChangeTicketCheck`), because a node
   * refuses an unknown key for good. An authentik ticket is the ID token of authentik: no device key.
   */
  async approve(id: string, ticket: string, source: "authentik" | "device" = "authentik"): Promise<ApproveResult> {
    const record = this.deps.store.change(id);
    const error = this.approvalError(record, ticket, source);
    if (error !== undefined || !record) return { ok: false, error: error ?? UNKNOWN_CHANGE };
    // No await between the check and the new state, so that only one approval takes the change.
    const saved = this.deps.store.saveChange({ ...record, state: "approved", ticket });
    this.deps.approvals.endChange(id, "approved");
    this.closePush(id);
    this.note(`change approved id=${logToken(id)} op=${record.op} kid=${logToken(record.device.kid)}`);
    await saved;
    if (record.op === "device-remove") await this.deps.store.removeDevice(record.device.kid);
    this.deliver(id).catch((error: unknown) => {
      this.note(`change delivery failed id=${logToken(id)} failed=${logToken(String(error))}`);
    });

    return { ok: true };
  }

  /** Why a ticket cannot approve a change, or undefined when it can. */
  private approvalError(record: ChangeRecord | undefined, ticket: string, source: string): string | undefined {
    if (!isTicketForm(ticket)) return NOT_A_TICKET;
    if (!record) return NO_SUCH_CHANGE;
    if (record.state !== "pending" || this.over(record)) return UNKNOWN_CHANGE;
    if (ticketNonce(ticket) !== record.nonce) return NOT_FOR_THIS_CHANGE;

    return source === "device" ? this.ticketCheck.error(record, ticket) : undefined;
  }

  /** The owner refuses a pending change. False when it is unknown or not pending. */
  async deny(id: string, by: string): Promise<boolean> {
    const reason = "the owner refused";
    if (!(await this.endPending(id, reason))) return false;
    await this.rememberDeclined(this.deps.store.change(id));
    this.deps.approvals.endChange(id, reason);
    this.note(`change denied id=${logToken(id)} by=${logToken(by)}`);

    return true;
  }

  /**
   * The authentik entry of a change ended without an approval, for example after a failed sign-in. The change ends as
   * denied with that reason (expired when it is over), so that the owner can begin a new change of the device at once.
   */
  async approvalEnded(id: string, reason: string): Promise<void> {
    if (await this.endPending(id, reason)) this.note(`change ended id=${logToken(id)} reason=${logToken(reason)}`);
  }

  /** Ends a pending change with a reason. False when it is unknown or not pending. */
  private async endPending(id: string, reason: string): Promise<boolean> {
    const record = this.deps.store.change(id);
    if (record?.state !== "pending") return false;
    await this.deps.store.saveChange({ ...record, state: this.over(record) ? "expired" : "denied", reason });
    this.closePush(id);

    return true;
  }

  /** Sends the ticket of an approved change to each node that still waits for it. */
  async deliver(id: string): Promise<void> {
    const record = this.deps.store.change(id);
    if (!record?.ticket || record.state !== "approved" || this.over(record)) return;
    const { ticket } = record;
    await Promise.all(waitingHosts(record).map((hostId) => this.deliverTo(id, hostId, ticket)));
  }

  /** Begins a change for every node with sudo, or for the host ids `only`. */
  private async begin(draft: {
    op: ChangeOp;
    device: AddedDevice | RemovedDevice;
    createdAt: number;
    by: string;
    only?: string[];
  }): Promise<ChangeRecord> {
    const { op, device, createdAt, by } = draft;
    if (this.pending().some((record) => record.device.kid === device.kid)) throw new ChangeRefused(CHANGE_WAITS);
    const hosts = this.nodeMap(draft.only);
    const exp = Math.floor(createdAt / 1000) + MAX_CHANGE_LIFE_SECONDS;
    const nodes = Object.values(hosts);
    const nonce = this.nonceOf({ op, nodes, device, exp });
    const perNode = Object.fromEntries(Object.keys(hosts).map((hostId) => [hostId, "waiting" as const]));
    const record: ChangeRecord = {
      ...{ id: this.newId(), op, device, nodes, hosts, nonce, exp },
      ...{ createdAt, by, state: "pending", perNode },
    };
    await this.deps.store.saveChange(record);
    this.deps.approvals.addChange({ id: record.id, nonce, exp });
    this.sendPush(record);
    this.note(`change begun id=${logToken(record.id)} op=${op} kid=${logToken(device.kid)} by=${logToken(by)}`);

    return record;
  }

  /**
   * The push of a new change. The name of a removed device comes from the enrolled list, else its id. The nodes are
   * named by the display names of their hosts, which the owner can change on the hub.
   */
  private sendPush(record: ChangeRecord): void {
    const { push, hostName } = this.deps;
    if (!push) return;
    const { device } = record;
    const name = "name" in device ? device.name : this.devices().find((item) => item.kid === device.kid)?.name;
    const nodes = hostName ? Object.keys(record.hosts).map(hostName) : record.nodes;
    this.pushed.add(record.id);
    this.safePush(push, changeMessage({ ...record, nodes }, name ?? device.kid));
  }

  /** Closes the notification of a change that ended, when its push went out. */
  private closePush(id: string): void {
    const { push } = this.deps;
    if (!push || !this.pushed.delete(id)) return;
    this.safePush(push, changeCloseMessage(id));
  }

  /** A push is a hint: a failure is only a log line. */
  private safePush(push: (message: PushMessage) => unknown, message: PushMessage): void {
    try {
      void Promise.resolve(push(message)).catch((error: unknown) => {
        this.note(`push failed=${logToken(String(error))}`);
      });
    } catch (error) {
      this.note(`push failed=${logToken(String(error))}`);
    }
  }

  /** The version 3 request in base64url, with a new random part. Throws when it is longer than the helper takes. */
  private nonceOf(fields: Omit<ChangeRequest, "v" | "rand">): string {
    // eslint-disable-next-line id-length -- `v` is the version field of the request format
    const request: ChangeRequest = { v: 3, ...fields, rand: this.random() };
    const canonical = Buffer.from(canonicalChange(request), "utf8");
    if (canonical.length > MAX_CHANGE_BYTES) throw new ChangeRefused("the change is too long");

    return canonical.toString("base64url");
  }

  /** The host id and node name of each host with sudo (of `only`, when given), by node name. */
  private nodeMap(only?: string[]): Record<string, string> {
    const hosts = this.cache
      .sudoHosts()
      .filter(({ hostId }) => !only || only.includes(hostId))
      .sort((left, right) => left.node.localeCompare(right.node));
    if (hosts.length === 0) throw new ChangeRefused(NO_SUDO_NODES);
    const map: Record<string, string> = {};
    const seen = new Set<string>();

    for (const { hostId, node } of hosts) {
      if (!sendableText(node)) throw new ChangeRefused(UNSENDABLE);
      if (seen.has(node)) throw new ChangeRefused(`two hosts report the node name ${node}`);
      seen.add(node);
      map[hostId] = node;
    }

    return map;
  }

  /** One delivery to one node at a time. A `waiting` answer changes nothing: a later try sends the ticket again. */
  private async deliverTo(id: string, hostId: string, ticket: string): Promise<void> {
    const key = `${id} ${hostId}`;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);

    try {
      const state = await this.delivery.send(hostId, ticket);
      if (!isWaiting(state)) await this.recordState(id, hostId, state);
    } catch (error) {
      // The state is in memory; only the write of the file failed.
      this.note(`change write failed id=${logToken(id)} failed=${logToken(String(error))}`);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async recordState(id: string, hostId: string, state: NodeChangeState): Promise<void> {
    const record = this.deps.store.change(id);
    if (!record || !replaces(record.perNode[hostId], state)) return;
    record.perNode[hostId] = state;
    const saved = this.deps.store.saveChange(record);
    this.note(`change node id=${logToken(id)} host=${logToken(hostId)} state=${logToken(stateText(state))}`);
    await saved;
    if (record.op === "device-add" && isTaken(state)) await this.enroll(record);
    if (isTaken(state)) await this.refreshSignersOf(hostId);
  }

  /** The node holds a changed device list now: the cached kids and count follow. A failure is logged only. */
  private async refreshSignersOf(hostId: string): Promise<void> {
    try {
      await this.cache.refreshHost(hostId);
    } catch (error) {
      this.note(`signers refresh failed host=${logToken(hostId)} failed=${logToken(String(error))}`);
    }
  }

  /** Keeps the signers of the hosts with sudo in the store. A failed write is audited. */
  private async saveSigners(summaries: Record<string, SignerSummary>): Promise<void> {
    try {
      await this.deps.store.saveSigners(summaries);
    } catch (error) {
      this.note(`signers write failed=${logToken(String(error))}`);
    }
  }

  /** The device of an add enters the list, unless it is there or a newer removal of it was approved. */
  private async enroll(record: ChangeRecord): Promise<void> {
    const device = record.device as AddedDevice;
    if (this.devices().some((entry) => entry.kid === device.kid)) return;
    const removedLater = this.changes().some(
      (other) =>
        other.op === "device-remove" &&
        other.device.kid === device.kid &&
        other.state === "approved" &&
        other.createdAt >= record.createdAt,
    );
    if (removedLater) return;
    const { kid, name, approver, key } = device;
    await this.deps.store.saveDevice({ kid, name, approver, key, fingerprint: fingerprint(key), addedAt: this.now() });
  }

  /** Asks the host for its signers, delivers what waits for it, then begins the catch-up adds that it may need. */
  private async onHostOnline(hostId: string): Promise<void> {
    await this.cache.refreshHost(hostId);
    const ready = this.changes().filter(
      (record) => record.state === "approved" && !this.over(record) && isWaiting(record.perNode[hostId]),
    );
    await Promise.all(ready.map((record) => this.deliverTo(record.id, hostId, record.ticket ?? "")));
    await this.autoCatchUp();
  }

  private registerPending(): void {
    for (const record of this.pending()) {
      if (!this.over(record)) this.deps.approvals.addChange({ id: record.id, nonce: record.nonce, exp: record.exp });
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = this.timers.setTimeout(() => {
      void this.tick();
    }, RETRY_MS);
  }

  /** Ends the changes that are over, retries the waiting nodes, then waits for the next turn. */
  private async tick(): Promise<void> {
    try {
      for (const record of this.changes()) if (this.over(record)) await this.expire(record.id);
      await Promise.all(this.changes().map((record) => this.deliver(record.id)));
    } catch (error) {
      this.note(`retry failed=${logToken(String(error))}`);
    } finally {
      this.schedule();
    }
  }

  /**
   * A pending change ends as expired. An approved one marks each node that still waits as expired, except a node whose
   * delivery is under way: its answer comes first, and the next turn marks it if it still waits.
   */
  private async expire(id: string): Promise<void> {
    const reason = "the change expired";

    if (await this.endPending(id, reason)) {
      // A catch-up add that nobody answered in its whole life counts as turned down, so that it does not come back.
      await this.rememberDeclined(this.deps.store.change(id));
      this.deps.approvals.endChange(id, reason);
      this.note(`change expired id=${logToken(id)}`);
      return;
    }

    // Read again: an answer may have come in since the list of this turn was made.
    const record = this.deps.store.change(id);
    const waiting = record?.state === "approved" ? waitingHosts(record) : [];
    const idle = waiting.filter((hostId) => !this.inFlight.has(`${id} ${hostId}`));
    if (!record || idle.length === 0) return;
    for (const hostId of idle) record.perNode[hostId] = "expired";
    await this.deps.store.saveChange(record);
  }

  private over(record: ChangeRecord): boolean {
    return this.now() >= record.exp * 1000;
  }

  private note(text: string): void {
    this.deps.audit(`audit sudo ${text}`);
  }
}
