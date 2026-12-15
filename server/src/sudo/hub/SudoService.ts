import * as client from "openid-client";
import type { HostClient, HubBus } from "../../hosts";
import { plain } from "../../push";
import type { PushMessage } from "../../push";
import { logToken } from "../../roles";
import { isObject } from "../../shared/requests";
import { systemTimers } from "../../shared/timers";
import type { Timers } from "../../shared/timers";
import { sudoCloseMessage, sudoRequestMessage } from "./notify";
import { SudoPending } from "./SudoPending";
import type { PendingSudo, SudoEntry } from "./SudoPending";
import { isTicketForm, NOT_A_TICKET, ticketNonce } from "./ticket";

// Hub service for sudo approval. A node tells the hub about a request with the `sudo.request` event. The service
// builds the authentik link (the request is the OIDC nonce), gives the link to the node, and sends one push. When the
// owner approves, authentik sends the browser to the callback. The service exchanges the code and gives the ID token
// to the node. The hub never shows or checks the command: the authentik page shows it, and the helper on the node
// checks the token. The service decodes only `exp` of the request.

const NODE_API = "/api/sudo";
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The longest life of a request, in seconds. The helper refuses a longer one too. */
const MAX_LIFE_SECONDS = 600;
const MAX_REASON_CHARS = 120;
const NAMES_TIMEOUT_MS = 3000;

export const NOT_SET_UP = "sudo approval is not set up on the hub";
const NOT_VALID = "the request is not valid";
export const UNKNOWN = "unknown or finished request";
export const SIGN_IN_FAILED = "the sign-in failed";
export const GONE = "the requester is gone";
export const NO_TICKET = "the node did not take the ticket";
export const NOT_FOR_THIS_REQUEST = "the ticket is not for this request";
export const NO_AUTHENTIK = "authentik is not set up";
const NOT_READY = "This sudo request has ended or is not ready yet.";
/** The page of the app where the owner approves with a device. */
const ACCESS_PAGE = "/access";

/** `authorizationCodeGrant` of openid-client, narrowed to what the service needs. Tests give a fake. */
export type SudoExchange = (
  config: client.Configuration,
  callbackUrl: URL,
  checks: { expectedState: string; expectedNonce: string; pkceCodeVerifier: string },
) => Promise<{ id_token?: string }>;

export interface SudoServiceDeps {
  /** authentik's page. Without it and without `accessLink`, sudo is off and every request is refused. */
  oidc?: {
    /** `<public_url>/sudo/callback`. */
    redirectUri: string;
    discover: () => Promise<client.Configuration>;
    exchange: SudoExchange;
  };
  /**
   * `<public_url>/access`: the link that a node gets when the hub has no authentik. The owner then approves with a
   * device ticket on that page.
   */
  accessLink?: string;
  /** True when the node takes only device tickets (its helper has no authentik). Missing: no node is device-only. */
  deviceOnly?: (hostId: string) => boolean;
  /**
   * True when the node's helper has at least one device signer. Without authentik, a request of a node that has none
   * is refused at once, because no ticket could approve it. Missing: no node takes device tickets.
   */
  acceptsDevices?: (hostId: string) => boolean;
  /** The client of a node: the in-process one for `local`. `undefined` when the node is not known. */
  client: (hostId: string) => HostClient | undefined;
  /** The names for the push. A failure or a slow answer gives the ids. */
  names: (nodeId: string, instanceId: string) => Promise<{ node: string; instance: string }>;
  push: (message: PushMessage) => unknown;
  /** Takes the ID token of an approved device change (`SudoChangeService.approve`). Missing: no change is approved. */
  approveChange?: (id: string, ticket: string) => Promise<CallbackResult>;
  /**
   * A change entry ended here without an approval (a failed sign-in, no link, its expiry): the change service ends the
   * change with the reason (`SudoChangeService.approvalEnded`).
   */
  onChangeEnded?: (id: string, reason: string) => void;
  audit: (line: string) => void;
  now?: () => number;
  timers?: Timers;
  newId?: () => string;
}

type PostResult = "ok" | "gone" | "failed";

export type CallbackResult = { ok: true } | { ok: false; error: string };

/**
 * A request of `GET /api/sudo/requests`: `deviceOnly` when its node takes only device tickets. `nonce` is the canonical
 * request in base64url, which a device signs. It is not a secret: the phone must show the command anyway, and admins
 * already get it inside the authentik link.
 */
export type SudoRequestView = PendingSudo & { nonce: string; deviceOnly: boolean };

/** Where `/sudo/open/:id` sends the browser, or why it cannot. */
export type OpenResult = { link: string } | { status: 404 | 409; error: string };

/** A device change that waits for approval on authentik's page. */
export interface ChangeEntry {
  id: string;
  /** The canonical version 3 request in base64url. */
  nonce: string;
  /** The end of the change, in seconds. */
  exp: number;
}

/** Reads only `exp` (seconds) of the request: base64url, then JSON. `undefined` when it is not a number. */
function expOf(nonce: string): number | undefined {
  try {
    const request: unknown = JSON.parse(Buffer.from(nonce, "base64url").toString("utf8"));
    return isObject(request) && typeof request.exp === "number" && Number.isFinite(request.exp)
      ? request.exp
      : undefined;
  } catch {
    return undefined;
  }
}

interface SudoRequestFields {
  instanceId: string;
  nonce: string;
  /** The expiry of the request, in seconds. */
  exp: number;
  reason?: string;
}

/** The expiry of the request. `undefined` when it is over, too far away or not there. */
function liveExpiry(nonce: string, nowSeconds: number): number | undefined {
  const exp = expOf(nonce);
  if (exp === undefined || exp <= nowSeconds || exp > nowSeconds + MAX_LIFE_SECONDS) return undefined;
  return exp;
}

function reasonOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? plain(value, MAX_REASON_CHARS) : undefined;
}

/** Reads the fields of a `sudo.request`. `undefined` when a field is missing or the life of the request is wrong. */
function readRequestFields(data: Record<string, unknown>, nowSeconds: number): SudoRequestFields | undefined {
  const { instanceId, nonce } = data;
  if (typeof instanceId !== "string" || typeof nonce !== "string") return undefined;
  const exp = liveExpiry(nonce, nowSeconds);
  if (exp === undefined) return undefined;
  const reason = reasonOf(data.reason);
  return { instanceId, nonce, exp, ...(reason ? { reason } : {}) };
}

/** True for a sudo request of the node. A device change belongs to no node. */
function isRequestOf(entry: SudoEntry, hostId: string): boolean {
  return !entry.change && entry.pending.nodeId === hostId;
}

/**
 * How an entry ends. `reject: false`: the node already knows, so it gets no reject. `quiet`: the change service already
 * knows that a change entry ended, so it is not told.
 */
interface EndOptions {
  reject?: boolean;
  by?: string;
  quiet?: boolean;
}

/** The name of an error, for an audit line. The message stays out of the line. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "error";
}

export class SudoService {
  private readonly pending = new SudoPending();
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly newId: () => string;

  constructor(private readonly deps: SudoServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? systemTimers;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  /** A node event whose name starts with `sudo.`. It never throws, and it does not wait for the work. */
  onNodeEvent(hostId: string, type: string, data: unknown): void {
    try {
      if (type === "sudo.request") {
        this.onRequest(hostId, data).catch((error: unknown) => {
          this.note(`request node=${logToken(hostId)} failed=${logToken(String(error))}`);
        });
      } else if (type === "sudo.instance-off") {
        this.onInstanceOff(hostId, data);
      } else if (type === "sudo.cancel") {
        this.onCancel(hostId, data);
      }
    } catch (error) {
      this.note(`event=${logToken(type)} node=${logToken(hostId)} failed=${logToken(String(error))}`);
    }
  }

  /** An instance stopped sudo requests: its requests end. */
  private onInstanceOff(hostId: string, data: unknown): void {
    if (!isObject(data) || typeof data.instanceId !== "string") return;
    const { instanceId } = data;
    this.endWhere(
      (entry) => isRequestOf(entry, hostId) && entry.pending.instanceId === instanceId,
      "the instance stopped sudo requests",
    );
  }

  /** The node took a request back. */
  private onCancel(hostId: string, data: unknown): void {
    if (!isObject(data) || typeof data.requestId !== "string") return;
    // The node already rejected the request, so the hub sends no reject.
    const entry = this.pending.find(hostId, data.requestId);
    if (entry) void this.end(entry, GONE, { reject: false });
  }

  /**
   * The requests that wait for the owner. They hold no command and no verifier. The `link` holds the nonce: the list
   * goes to admins only, and the web page uses the link as the target of Open and never shows it as text.
   */
  list(): PendingSudo[] {
    return this.pending.list();
  }

  /** The requests of `list`, each with its nonce and marked when its node takes only device tickets. */
  requests(): SudoRequestView[] {
    const deviceOnly = this.deps.deviceOnly ?? (() => false);

    return this.list().map((pending) => ({
      ...pending,
      nonce: this.pending.get(pending.id)?.nonce ?? "",
      deviceOnly: deviceOnly(pending.nodeId),
    }));
  }

  /** The target of `/sudo/open/:id`: the authentik link. Without authentik there is no page to open. */
  open(id: string): OpenResult {
    if (!this.deps.oidc) return { status: 409, error: NO_AUTHENTIK };
    const link = this.link(id);

    return link === undefined ? { status: 404, error: NOT_READY } : { link };
  }

  /** The authentik link of a pending request, for the redirect of the push. `undefined` when it is unknown or not ready. */
  link(id: string): string | undefined {
    const entry = this.pending.get(id);
    if (!entry || entry.pending.link === "") return undefined;
    return entry.pending.link;
  }

  /** The node lost its stream: it cannot get a ticket any more. */
  onNodeOffline(hostId: string): void {
    this.endWhere((entry) => isRequestOf(entry, hostId), "the node went offline");
  }

  /**
   * A device change waits for approval: authentik's page can approve it like a sudo request, through `/sudo/open/:id`
   * and the callback. Its ID token goes to `approveChange`, not to a node. It has no push: the owner began it on the
   * page. Without authentik, or for an id that is taken, nothing happens.
   */
  addChange(change: ChangeEntry): void {
    const { oidc } = this.deps;
    if (!oidc || this.pending.get(change.id)) return;

    const entry: SudoEntry = {
      pending: {
        id: change.id,
        nodeId: "",
        requestId: change.id,
        instanceId: "",
        createdAt: this.now(),
        expiresAt: change.exp * 1000,
        link: "",
      },
      codeVerifier: client.randomPKCECodeVerifier(),
      nonce: change.nonce,
      pushed: false,
      claimed: false,
      change: true,
    };
    this.pending.add(entry);
    this.endAtExpiry(entry, "the change expired");
    this.note(`new change id=${logToken(change.id)}`);
    void this.makeLink(entry, oidc).then((link) => {
      if (link !== undefined && this.pending.get(change.id)) entry.pending.link = link;
    });
  }

  /** A device change was approved, refused or expired in the change service: its entry ends with that reason. */
  endChange(id: string, reason = "the change ended"): void {
    const entry = this.pending.get(id);
    if (entry?.change) void this.end(entry, reason, { quiet: true });
  }

  /** Takes the `sudo.` events of the nodes and the end of a node from the hub bus. The result ends the subscriptions. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    const offs = [
      bus.subscribe("node.sudo.request", ({ host, value }) => {
        this.onNodeEvent(host, "sudo.request", value);
      }),
      bus.subscribe("node.sudo.instance-off", ({ host, value }) => {
        this.onNodeEvent(host, "sudo.instance-off", value);
      }),
      bus.subscribe("node.sudo.cancel", ({ host, value }) => {
        this.onNodeEvent(host, "sudo.cancel", value);
      }),
      bus.subscribe("host.offline", ({ host }) => {
        this.onNodeOffline(host);
      }),
      bus.subscribe("host.removed", ({ host }) => {
        this.onNodeOffline(host);
      }),
    ];

    return () => {
      for (const off of offs) off();
    };
  }

  /** The owner refuses a request. False when it is unknown, finished, or an approval already works on it. */
  async deny(id: string, by: string): Promise<boolean> {
    const entry = this.pending.get(id);
    // A device change is refused through the change service, which ends its entry here.
    if (!entry || entry.claimed || entry.change) return false;
    await this.end(entry, "the owner refused", { by });
    return true;
  }

  /**
   * The browser comes back from authentik. The state names the request. The code is exchanged for the ID token, and
   * the token goes to the node. The answer says nothing about the command.
   */
  async callback(url: URL): Promise<{ ok: true } | { ok: false; error: string }> {
    const state = url.searchParams.get("state");
    const claim = this.claim(state);
    if (!claim) return { ok: false, error: UNKNOWN };
    const { entry, oidc } = claim;
    const token = await this.exchangeIdToken(entry, oidc, url);

    if (!token) {
      await this.end(entry, SIGN_IN_FAILED);
      return { ok: false, error: SIGN_IN_FAILED };
    }

    if (!this.pending.get(claim.state)) return { ok: false, error: UNKNOWN };
    return entry.change ? this.giveChangeTicket(entry, token) : this.giveTicket(entry, token);
  }

  /**
   * A trusted device signed a ticket for a pending request: it goes to the node exactly like an ID token of authentik.
   * The hub checks the form of the ticket and that its `nonce` is the request; the helper checks the signature. The
   * first valid ticket wins: the claim comes with no await after the checks, so a second one finds no request.
   */
  deviceTicket(id: string, ticket: string): Promise<CallbackResult> {
    if (!isTicketForm(ticket)) return Promise.resolve({ ok: false, error: NOT_A_TICKET });
    const entry = this.pending.get(id);
    if (!entry || entry.change || entry.claimed || entry.pending.link === "")
      return Promise.resolve({ ok: false, error: UNKNOWN });
    if (ticketNonce(ticket) !== entry.nonce) return Promise.resolve({ ok: false, error: NOT_FOR_THIS_REQUEST });
    entry.claimed = true;
    this.note(`device ticket id=${logToken(id)} node=${logToken(entry.pending.nodeId)}`);

    return this.giveTicket(entry, ticket);
  }

  /** Gives the ID token of a device change to the change service, which stores it and carries it to the nodes. */
  private async giveChangeTicket(entry: SudoEntry, token: string): Promise<CallbackResult> {
    const approve = this.deps.approveChange;
    const result: CallbackResult = approve ? await approve(entry.pending.id, token) : { ok: false, error: NOT_SET_UP };
    // The change service ends the entry itself on an approval. A refusal ends the change there too.
    await (result.ok ? this.end(entry, "approved", { quiet: true }) : this.end(entry, result.error));

    return result;
  }

  /**
   * Claims the request that the state of a callback names, so that only one callback works on it. `undefined` when no
   * callback may use it. The check and the claim have no await between them.
   */
  private claim(
    state: string | null,
  ): { state: string; entry: SudoEntry; oidc: NonNullable<SudoServiceDeps["oidc"]> } | undefined {
    const entry = state ? this.pending.get(state) : undefined;
    const { oidc } = this.deps;
    if (!state || !entry || !oidc || entry.claimed || entry.pending.link === "") return undefined;
    entry.claimed = true;
    return { state, entry, oidc };
  }

  /** Exchanges the code of the callback for the ID token. `undefined` when the exchange fails. */
  private async exchangeIdToken(
    entry: SudoEntry,
    oidc: NonNullable<SudoServiceDeps["oidc"]>,
    url: URL,
  ): Promise<string | undefined> {
    try {
      // openid-client takes the redirect_uri of the token request from this URL. Behind a proxy the request URL has
      // another origin, so the URL is the configured redirect address with the query of the request.
      const callbackUrl = new URL(oidc.redirectUri);
      callbackUrl.search = url.search;
      const tokens = await oidc.exchange(await oidc.discover(), callbackUrl, {
        expectedState: entry.pending.id,
        expectedNonce: entry.nonce,
        pkceCodeVerifier: entry.codeVerifier,
      });
      return tokens.id_token;
    } catch (error) {
      this.note(`exchange id=${logToken(entry.pending.id)} failed=${logToken(errorName(error))}`);
      return undefined;
    }
  }

  /** Gives the ID token to the node and ends the request by the answer. */
  private async giveTicket(entry: SudoEntry, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const result = await this.post(entry.pending, "ticket", { token });

    if (result === "ok") {
      await this.end(entry, "approved", { reject: false });
      return { ok: true };
    }

    if (result === "gone") {
      await this.end(entry, GONE, { reject: false });
      return { ok: false, error: GONE };
    }

    await this.end(entry, NO_TICKET);
    return { ok: false, error: NO_TICKET };
  }

  /** The hub stops: every entry is rejected, so that no session waits for a hub that is gone. */
  stop(): void {
    // A device change stays pending in its store: the next start gives it to this service again.
    this.endWhere(() => true, "the hub restarted", { quiet: true });
  }

  private async onRequest(hostId: string, data: unknown): Promise<void> {
    if (!isObject(data) || typeof data.requestId !== "string" || !ID_RE.test(data.requestId)) {
      this.note(`request node=${logToken(hostId)} dropped: no valid request id`);
      return;
    }

    const requestId = data.requestId;

    const refusal = this.refusalFor(hostId);

    if (refusal !== undefined) {
      await this.refuse(hostId, requestId, refusal);
      return;
    }

    const fields = readRequestFields(data, this.now() / 1000);

    if (!fields) {
      await this.refuse(hostId, requestId, NOT_VALID);
      return;
    }

    if (this.pending.find(hostId, requestId)) return;
    const entry = this.addEntry(hostId, requestId, fields);
    await this.prepare(entry);
  }

  /**
   * Why a request of a node cannot be approved, or undefined when it can: on authentik's page, or with a device on
   * Access requests when the node has a device signer.
   */
  private refusalFor(hostId: string): string | undefined {
    if (this.deps.oidc) return undefined;
    if (this.deps.accessLink === undefined) return NOT_SET_UP;

    return this.deps.acceptsDevices?.(hostId)
      ? undefined
      : `node ${hostId} accepts no device tickets and the hub has no authentik`;
  }

  /** Adds a request to the list and starts its expiry timer. */
  private addEntry(hostId: string, requestId: string, fields: SudoRequestFields): SudoEntry {
    const id = this.newId();

    const entry: SudoEntry = {
      pending: {
        id,
        nodeId: hostId,
        requestId,
        instanceId: fields.instanceId,
        ...(fields.reason ? { reason: fields.reason } : {}),
        createdAt: this.now(),
        expiresAt: fields.exp * 1000,
        link: "",
      },
      codeVerifier: client.randomPKCECodeVerifier(),
      nonce: fields.nonce,
      pushed: false,
      claimed: false,
    };
    this.pending.add(entry);
    this.endAtExpiry(entry, "the request expired");
    this.note(`new id=${logToken(id)} node=${logToken(hostId)} instance=${logToken(fields.instanceId)}`);
    return entry;
  }

  /** Starts the timer that ends an entry at its expiry. */
  private endAtExpiry(entry: SudoEntry, reason: string): void {
    entry.timer = this.timers.setTimeout(
      () => {
        void this.end(entry, reason);
      },
      Math.max(0, entry.pending.expiresAt - this.now()),
    );
  }

  /** The authentik link of an entry: the state is its id, the nonce its request. `undefined` ends the entry. */
  private async makeLink(entry: SudoEntry, oidc: NonNullable<SudoServiceDeps["oidc"]>): Promise<string | undefined> {
    try {
      const config = await oidc.discover();
      return client.buildAuthorizationUrl(config, {
        redirect_uri: oidc.redirectUri,
        scope: "openid",
        state: entry.pending.id,
        nonce: entry.nonce,
        code_challenge: await client.calculatePKCECodeChallenge(entry.codeVerifier),
        code_challenge_method: "S256",
      }).href;
    } catch (error) {
      this.note(`link id=${logToken(entry.pending.id)} failed=${logToken(errorName(error))}`);
      await this.end(entry, "the sign-in link could not be made");
      return undefined;
    }
  }

  /** The link that the node prints: authentik's page, or else Access requests, where a device approves. */
  private linkFor(entry: SudoEntry): Promise<string | undefined> {
    const { oidc } = this.deps;

    return oidc ? this.makeLink(entry, oidc) : Promise.resolve(this.deps.accessLink);
  }

  /** The push of a new request. Without authentik, `/sudo/open` has nothing to open: it goes to Access requests. */
  private requestMessage(pending: PendingSudo, names: { node: string; instance: string }): PushMessage {
    const message = sudoRequestMessage(pending, names.node, names.instance);

    return this.deps.oidc ? message : { ...message, url: ACCESS_PAGE };
  }

  /** Makes the link, gives it to the node, then sends the push. Each step checks that the entry still exists. */
  private async prepare(entry: SudoEntry): Promise<void> {
    const { pending } = entry;
    const link = await this.linkFor(entry);
    if (link === undefined || !this.pending.get(pending.id)) return;
    pending.link = link;
    const result = await this.post(pending, "link", { url: link });
    if (!this.pending.get(pending.id)) return;

    if (result !== "ok") {
      await (result === "gone"
        ? this.end(entry, GONE, { reject: false })
        : this.end(entry, "the link could not be sent to the node"));
      return;
    }

    const names = await this.lookupNames(pending);
    if (!this.pending.get(pending.id)) return;
    entry.pushed = true;
    this.send(this.requestMessage(pending, names));
  }

  private async lookupNames(pending: PendingSudo): Promise<{ node: string; instance: string }> {
    const fallback = { node: pending.nodeId, instance: pending.instanceId };
    let timer: unknown;

    try {
      const timeout = new Promise<typeof fallback>((resolve) => {
        timer = this.timers.setTimeout(() => {
          resolve(fallback);
        }, NAMES_TIMEOUT_MS);
      });
      return await Promise.race([this.deps.names(pending.nodeId, pending.instanceId), timeout]);
    } catch {
      return fallback;
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  private endWhere(test: (entry: SudoEntry) => boolean, reason: string, options: EndOptions = {}): void {
    for (const entry of this.pending.where(test)) void this.end(entry, reason, options);
  }

  /**
   * Ends an entry: it leaves the store at once, the node gets the reason (unless it already knows), the push closes
   * and one audit line is written. A device change has no node: the change service gets the reason instead (unless it
   * already knows). The calls to the node and the push never throw.
   */
  private async end(entry: SudoEntry, reason: string, options: EndOptions = {}): Promise<void> {
    const { pending } = entry;
    if (!this.pending.remove(pending.id)) return;
    this.timers.clearTimeout(entry.timer);
    const by = options.by ? ` by=${logToken(options.by)}` : "";
    this.note(
      `end id=${logToken(pending.id)} node=${logToken(pending.nodeId)} instance=${logToken(pending.instanceId)} reason=${logToken(reason)}${by}`,
    );
    if (entry.pushed) this.send(sudoCloseMessage(pending));
    await (entry.change ? this.tellChangeService(entry, reason, options) : this.tellNode(entry, reason, options));
  }

  /** The change service learns that a change entry ended, unless it ended the entry itself. */
  private tellChangeService(entry: SudoEntry, reason: string, options: EndOptions): Promise<void> {
    if (!options.quiet) this.deps.onChangeEnded?.(entry.pending.id, reason);

    return Promise.resolve();
  }

  /** The node gets the reason of the end, unless it already knows. */
  private async tellNode(entry: SudoEntry, reason: string, options: EndOptions): Promise<void> {
    const { pending } = entry;
    if (options.reject === false) return;
    const result = await this.post(pending, "reject", { reason });
    if (result === "failed") this.note(`reject failed id=${logToken(pending.id)} node=${logToken(pending.nodeId)}`);
  }

  /** Refuses a request that has no entry. */
  private async refuse(hostId: string, requestId: string, reason: string): Promise<void> {
    this.note(`refused node=${logToken(hostId)} reason=${logToken(reason)}`);
    const result = await this.postTo(hostId, requestId, "reject", { reason });
    if (result === "failed") this.note(`reject failed node=${logToken(hostId)}`);
  }

  private post(pending: PendingSudo, op: "link" | "ticket" | "reject", json: unknown): Promise<PostResult> {
    return this.postTo(pending.nodeId, pending.requestId, op, json);
  }

  /** One call to a node route. A 404 means that the node dropped the request: the requester is gone. */
  private async postTo(
    hostId: string,
    requestId: string,
    op: "link" | "ticket" | "reject",
    json: unknown,
  ): Promise<PostResult> {
    const node = this.deps.client(hostId);
    if (!node) return "failed";

    try {
      const reply = await node.call("POST", `${NODE_API}/requests/${requestId}/${op}`, { json });
      if (reply.status === 404) return "gone";
      return reply.status >= 200 && reply.status < 300 ? "ok" : "failed";
    } catch {
      return "failed";
    }
  }

  private send(message: PushMessage): void {
    try {
      void Promise.resolve(this.deps.push(message)).catch((error: unknown) => {
        this.note(`push failed=${logToken(String(error))}`);
      });
    } catch (error) {
      this.note(`push failed=${logToken(String(error))}`);
    }
  }

  private note(text: string): void {
    this.deps.audit(`audit sudo ${text}`);
  }
}
