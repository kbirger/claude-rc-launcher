import { randomBytes } from "node:crypto";
import type { HostClient, HubBus } from "../../hosts";
import { logToken } from "../../roles";
import { systemTimers } from "../../shared/timers";
import type { Timers } from "../../shared/timers";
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
import { SignerCache } from "./SignerCache";
import type { SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice, NodeChangeState, SudoDeviceStore } from "./SudoDeviceStore";

// Hub service for device changes: add or remove one sudo device on every node with sudo (spec decisions 6, 7, 10).
// The hub makes the version 3 request, gets it approved (authentik's page through SudoService, or a trusted device),
// and carries the ticket to each node until the change ends. The hub never decides trust: each node's helper checks
// the ticket, its own name in the node list, and the order of changes of a device.

/** A refusal of a change that the caller made. The message is for the owner. */
export class ChangeRefused extends Error {
  override name = "ChangeRefused";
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
    "load" | "devices" | "changes" | "change" | "saveChange" | "saveDevice" | "removeDevice"
  >;
  /** The client of a host: the in-process one for `local`. `undefined` when the host is not known. */
  client: (hostId: string) => HostClient | undefined;
  /** Every host id of the hub, `local` included. */
  hostIds: () => string[];
  approvals: { addChange(entry: ChangeApproval): void; endChange(id: string): void };
  audit: (line: string) => void;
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
const NOT_A_TICKET = "the ticket is not a signed token";
const UNSENDABLE = "the name has a character that cannot be sent";
/** A ticket is a compact JWS: three base64url parts with dots. The node checks the rest. */
const TICKET_FORM = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TICKET = 16_384;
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

function waitingHosts(record: ChangeRecord): string[] {
  return Object.entries(record.perNode).flatMap(([hostId, state]) => (isWaiting(state) ? [hostId] : []));
}

function stateText(state: NodeChangeState): string {
  return typeof state === "string" ? state : `refused:${state.refused}`;
}

export class SudoChangeService {
  private readonly cache: SignerCache;
  private readonly delivery: ChangeDelivery;
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly newId: () => string;
  private readonly random: () => string;
  private timer: unknown;
  private stopped = true;

  constructor(private readonly deps: SudoChangeDeps) {
    this.cache = new SignerCache(deps.client);
    this.delivery = new ChangeDelivery(deps.client);
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? systemTimers;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.random = deps.random ?? (() => randomBytes(16).toString("base64url"));
  }

  /** Reads the store, gives the pending changes to authentik's path again, asks the hosts and starts the retries. */
  async start(): Promise<void> {
    this.stopped = false;

    try {
      await this.deps.store.load();
      this.registerPending();
    } catch (error) {
      this.note(`store failed=${logToken(String(error))}`);
    }

    await this.refreshSigners();
    this.schedule();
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
        this.onHostOnline(host).catch((error: unknown) => {
          this.note(`host online host=${logToken(host)} failed=${logToken(String(error))}`);
        });
      }),
      bus.subscribe("host.removed", ({ host }) => {
        this.cache.forget(host);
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

  /** Begins an add of a device on every node with sudo. Throws ChangeRefused. */
  async beginAdd(input: AddInput, by: string): Promise<ChangeRecord> {
    const createdAt = this.now();
    checkText("name", input.name);
    checkText("approver", input.approver);
    const key = checkedKey(input.key);
    const kid = deviceId(key);
    if (this.devices().some((device) => device.kid === kid)) throw new ChangeRefused("the device is already enrolled");
    const device: AddedDevice = { kid, name: input.name, approver: input.approver, key };

    return this.begin({ op: "device-add", device, createdAt, by });
  }

  /** Begins a removal of a device from every node with sudo. Throws ChangeRefused. */
  beginRemove(kid: string, by: string): Promise<ChangeRecord> {
    const createdAt = this.now();
    if (!KID_FORM.test(kid)) return Promise.reject(new ChangeRefused("not a device id"));

    return this.begin({ op: "device-remove", device: { kid }, createdAt, by });
  }

  /**
   * A signer approved a pending change: the ticket is stored and goes to every node. The hub checks only the form of
   * the ticket. A finished change, or a second approval, is refused.
   */
  async approve(id: string, ticket: string): Promise<ApproveResult> {
    if (ticket.length > MAX_TICKET || !TICKET_FORM.test(ticket)) return { ok: false, error: NOT_A_TICKET };
    const record = this.deps.store.change(id);
    if (record?.state !== "pending" || this.over(record)) return { ok: false, error: UNKNOWN_CHANGE };
    // No await between the check and the new state, so that only one approval takes the change.
    const saved = this.deps.store.saveChange({ ...record, state: "approved", ticket });
    this.deps.approvals.endChange(id);
    this.note(`change approved id=${logToken(id)} op=${record.op} kid=${logToken(record.device.kid)}`);
    await saved;
    if (record.op === "device-remove") await this.deps.store.removeDevice(record.device.kid);
    await this.deliver(id);

    return { ok: true };
  }

  /** The owner refuses a pending change. False when it is unknown or not pending. */
  async deny(id: string, by: string): Promise<boolean> {
    const record = this.deps.store.change(id);
    if (record?.state !== "pending") return false;
    const saved = this.deps.store.saveChange({ ...record, state: "denied" });
    this.deps.approvals.endChange(id);
    this.note(`change denied id=${logToken(id)} by=${logToken(by)}`);
    await saved;

    return true;
  }

  /** Sends the ticket of an approved change to each node that still waits for it. */
  async deliver(id: string): Promise<void> {
    const record = this.deps.store.change(id);
    if (!record?.ticket || record.state !== "approved" || this.over(record)) return;
    const { ticket } = record;
    await Promise.all(waitingHosts(record).map((hostId) => this.deliverTo(id, hostId, ticket)));
  }

  private async begin(draft: {
    op: ChangeOp;
    device: AddedDevice | RemovedDevice;
    createdAt: number;
    by: string;
  }): Promise<ChangeRecord> {
    const { op, device, createdAt, by } = draft;
    if (this.pending().some((record) => record.device.kid === device.kid))
      throw new ChangeRefused("a change of this device waits for approval");
    const hosts = this.nodeMap();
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
    this.note(`change begun id=${logToken(record.id)} op=${op} kid=${logToken(device.kid)} by=${logToken(by)}`);

    return record;
  }

  /** The version 3 request in base64url, with a new random part. Throws when it is longer than the helper takes. */
  private nonceOf(fields: Omit<ChangeRequest, "v" | "rand">): string {
    // eslint-disable-next-line id-length -- `v` is the version field of the request format
    const request: ChangeRequest = { v: 3, ...fields, rand: this.random() };
    const canonical = Buffer.from(canonicalChange(request), "utf8");
    if (canonical.length > MAX_CHANGE_BYTES) throw new ChangeRefused("the change is too long");

    return canonical.toString("base64url");
  }

  /** The host id and node name of each host with sudo, by node name. Every node with sudo gets the change. */
  private nodeMap(): Record<string, string> {
    const hosts = this.cache.sudoHosts().sort((left, right) => left.node.localeCompare(right.node));
    if (hosts.length === 0) throw new ChangeRefused("no node has sudo set up");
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
    if (!record || !isWaiting(record.perNode[hostId])) return;
    record.perNode[hostId] = state;
    const saved = this.deps.store.saveChange(record);
    this.note(`change node id=${logToken(id)} host=${logToken(hostId)} state=${logToken(stateText(state))}`);
    await saved;
    if (record.op === "device-add" && (state === "applied" || state === "already")) await this.enroll(record);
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

  private async onHostOnline(hostId: string): Promise<void> {
    await this.cache.refreshHost(hostId);
    const ready = this.changes().filter(
      (record) => record.state === "approved" && !this.over(record) && isWaiting(record.perNode[hostId]),
    );
    await Promise.all(ready.map((record) => this.deliverTo(record.id, hostId, record.ticket ?? "")));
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
      for (const record of this.changes()) if (this.over(record)) await this.expire(record);
      await Promise.all(this.changes().map((record) => this.deliver(record.id)));
    } catch (error) {
      this.note(`retry failed=${logToken(String(error))}`);
    } finally {
      this.schedule();
    }
  }

  /** A pending change ends as expired. An approved one marks each node that still waits as expired. */
  private async expire(record: ChangeRecord): Promise<void> {
    if (record.state === "pending") {
      const saved = this.deps.store.saveChange({ ...record, state: "expired" });
      this.deps.approvals.endChange(record.id);
      this.note(`change expired id=${logToken(record.id)}`);
      await saved;
      return;
    }

    const waiting = record.state === "approved" ? waitingHosts(record) : [];
    if (waiting.length === 0) return;
    for (const hostId of waiting) record.perNode[hostId] = "expired";
    await this.deps.store.saveChange(record);
  }

  private over(record: ChangeRecord): boolean {
    return this.now() >= record.exp * 1000;
  }

  private note(text: string): void {
    this.deps.audit(`audit sudo ${text}`);
  }
}
