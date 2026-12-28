import { stat } from "node:fs/promises";
import { join } from "node:path";
import { NO_WAITING_REQUEST } from "../constants";
import { parseCommand } from "../provisioner";
import { MAINTENANCE_INSTANCE, RUN_TIMEOUT_MS } from "../sshrunner";
import type { SshRun, SshRunner } from "../sshrunner";
import { ensureTopFolder, MAX_SOCKET_PATH, removeQuietly } from "./files";
import type { Chown } from "./files";
import type { GrantAgentOptions } from "./GrantAgent";
import { endedConfig, grantConfig, knownHostsLine } from "./grantconfig";
import type { GrantPlatform, GrantSetup, Owner } from "./GrantPlatform";
import type { GrantTable } from "./GrantTable";
import type { PendingSigns } from "./PendingSigns";
import type { AccessResult } from "./SshBroker";

const SIGNATURE_LEN = 64;
/** The files of one grant in the folder of its instance. */
const GRANT_SUFFIXES = [".sock", ".config", ".known_hosts", ".pub"];
/** How many config files of ended grants stay. A start of the node removes them all. */
const MAX_ENDED = 50;

/** A rule of the grants of a node refused a request. The routes answer with `status` and the message. */
export class NodeGrantError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "NodeGrantError";
  }
}

/** A checked `POST /grants` body. */
export interface GrantRequest {
  grantId: string;
  requestId?: string;
  instanceId: string;
  targetId: string;
  publicBlob: Uint8Array;
  address: string;
  port: number;
  account: string;
  hostKey: string;
  endsAt: number;
  /** An SSH connection started the request: the agent of the instance uses the grant, so it needs no files. */
  trigger?: "connect";
}

/** The part of `SshBroker` that a grant needs: the request that the grant answers. */
export interface GrantBroker {
  isWaiting(requestId: string): boolean;
  activate(requestId: string, result: AccessResult): boolean;
  activateConnect(requestId: string): boolean;
  failConnects(reason: string): void;
}

/** The agent of one grant. */
export interface GrantAgentLike {
  /** Starts to listen. Returns the socket path (or pipe name) for the config file. */
  start(): Promise<string>;
  stop(): Promise<void>;
}

/** Makes the agent of a grant. It listens on the machine, so the wiring of the platform gives it. */
export type GrantAgentFactory = (options: GrantAgentOptions) => GrantAgentLike;

/** The answer of the hub to one sign request: a signature, or the reason it did not sign, with a code when the grant ended. */
export type SignOutcome = { error: string; code?: "grant-ended" } | { signature: Uint8Array };

export interface NodeGrantDeps {
  /** The top folder of the sockets and the files of the grants. */
  dir: string;
  broker: GrantBroker;
  signs: PendingSigns;
  /** Gets each open grant. The agents of the instances look for their grants there. */
  table: GrantTable;
  platform: GrantPlatform;
  probe: (config: string, targetId: string) => Promise<{ code: number; stderr: string }>;
  /** Runs one `ssh` child process on this machine, for a maintenance grant. */
  runSsh: SshRunner;
  signTimeoutMs: number;
  /** Changes the owner of the staged socket of an agent. For tests. */
  chown?: Chown;
  createAgent: GrantAgentFactory;
}

interface Grant {
  targetId: string;
  /** The agent and the folder of the instance with the three files. Missing for a grant that a connection started. */
  own?: { agent: GrantAgentLike; folder: string; owner?: Owner };
  /** True once a session of an instance has the path of the config file. */
  handedOut?: boolean;
  /** True for a grant of the hub itself, which no instance asked for. */
  maintenance: boolean;
}

function grantFilePath(folder: string, grantId: string, suffix: string): string {
  return join(folder, `${grantId}${suffix}`);
}

/**
 * The SSH grants of a node. For each grant it runs an agent, writes an `ssh` config file, a known_hosts file and the
 * public key file in the folder of the instance, and ends the waiting sign requests when the grant ends. A grant that
 * an SSH connection started has none of these: the agent of the instance finds it in the `GrantTable`. The routes in
 * `ssh/api/node.ts` parse a request, call one method and map a `NodeGrantError` to its status.
 */
export class NodeGrantManager {
  private readonly grants = new Map<string, Grant>();
  /** The config files that tell a session that its grant ended, oldest first. */
  private readonly ended: string[] = [];

  constructor(private readonly deps: NodeGrantDeps) {}

  /** The body of `GET /status`: whether the node has an `ssh` client and a usable top folder. */
  async status(): Promise<{ ssh: boolean; dir: boolean; reason?: string }> {
    let dirOk = false;

    try {
      await ensureTopFolder(this.deps.dir);
      dirOk = (await stat(this.deps.dir)).isDirectory();
    } catch {
      dirOk = false;
    }

    const client = await this.deps.platform.clientStatus();
    return { ssh: client.ssh, dir: dirOk, ...(client.reason === undefined ? {} : { reason: client.reason }) };
  }

  /**
   * Starts a grant: the folders, the agent and the three files. On a failure the grant is removed again and the error
   * is thrown on. A grant that answers a request of the node CLI also activates that request. A grant that answers the
   * request of a connection makes no agent and no files, and the answer is empty.
   */
  async open(request: GrantRequest): Promise<Partial<AccessResult>> {
    if (request.trigger === "connect") return this.openForConnection(request);
    const { dir, platform } = this.deps;
    const folder = join(dir, request.instanceId);
    this.requireOpenable(request, folder);

    const setup = await platform.prepare(folder, request.instanceId);
    if (!setup.ok) throw new NodeGrantError(409, setup.reason);
    const agent = this.makeAgent(request, folder, setup.owner);
    const maintenance = request.instanceId === MAINTENANCE_INSTANCE;
    const own = { agent, folder, ...(setup.owner ? { owner: setup.owner } : {}) };
    this.grants.set(request.grantId, { targetId: request.targetId, own, maintenance });
    let result: AccessResult;

    try {
      result = await this.startAndWrite(request, { agent, folder, setup });
    } catch (error) {
      await this.close(request.grantId);
      throw error;
    }

    // Before the broker lets the waiting logins go on: they look for the grant. It can also have ended by now.
    if (this.grants.has(request.grantId)) this.deps.table.add(request);
    if (request.requestId !== undefined) await this.handOut(request.grantId, request.requestId, result);
    return result;
  }

  /** Gives the files of a grant to the session that asked. Without that session, the grant ends and this is a 409. */
  private async handOut(grantId: string, requestId: string, result: AccessResult): Promise<void> {
    if (!this.deps.broker.activate(requestId, result)) {
      // The request ended while the agent started.
      await this.close(grantId);
      throw new NodeGrantError(409, NO_WAITING_REQUEST);
    }

    const grant = this.grants.get(grantId);
    if (grant) grant.handedOut = true;
  }

  /** Records a grant for the agent of its instance, then lets the waiting logins go on. */
  private openForConnection(request: GrantRequest): Partial<AccessResult> {
    const { grantId, requestId, targetId } = request;
    const { broker, table } = this.deps;
    this.requireNew(grantId);
    this.grants.set(grantId, { targetId, maintenance: false });
    table.add(request);

    if (requestId === undefined || !broker.activateConnect(requestId)) {
      this.grants.delete(grantId);
      table.remove(grantId);
      throw new NodeGrantError(409, NO_WAITING_REQUEST);
    }

    return {};
  }

  private requireNew(grantId: string): void {
    if (this.grants.has(grantId)) throw new NodeGrantError(409, "a grant with that id exists");
  }

  /** The rules that a grant must pass before the node makes any folder or agent for it. */
  private requireOpenable(request: GrantRequest, folder: string): void {
    const socketPath = grantFilePath(folder, request.grantId, ".sock");
    if (!this.deps.platform.socketFits(socketPath))
      throw new NodeGrantError(400, `the socket path is longer than ${MAX_SOCKET_PATH} bytes`);
    this.requireNew(request.grantId);
    // An answer to a request that ended (a timeout, a node restart) would start an agent that no session uses.
    if (request.requestId !== undefined && !this.deps.broker.isWaiting(request.requestId))
      throw new NodeGrantError(409, NO_WAITING_REQUEST);
  }

  private makeAgent(request: GrantRequest, folder: string, owner: Owner | undefined): GrantAgentLike {
    const transport = this.deps.platform.transport(request.grantId);

    return this.deps.createAgent({
      dir: folder,
      topDir: this.deps.dir,
      ...(transport ? { transport } : {}),
      ...(this.deps.chown ? { chown: this.deps.chown } : {}),
      grantId: request.grantId,
      publicBlob: request.publicBlob,
      comment: `claude-rc:${request.targetId}`,
      forwardSign: this.deps.signs.forwarder(request.grantId),
      signTimeoutMs: this.deps.signTimeoutMs,
      ...(owner ? { uid: owner.uid, gid: owner.gid } : {}),
    });
  }

  /** Starts the agent, writes the three files of the grant and gives the answer for the session. */
  private async startAndWrite(
    request: GrantRequest,
    started: { agent: GrantAgentLike; folder: string; setup: GrantSetup & { ok: true } },
  ): Promise<AccessResult> {
    const { agent, folder, setup } = started;
    const { platform } = this.deps;
    const socket = await agent.start();
    const config = grantFilePath(folder, request.grantId, ".config");
    const knownHosts = grantFilePath(folder, request.grantId, ".known_hosts");
    const identity = grantFilePath(folder, request.grantId, ".pub");
    await platform.writePrivate(
      knownHosts,
      knownHostsLine(request.address, request.port, request.hostKey),
      setup.owner,
    );
    await platform.writePrivate(
      identity,
      `ssh-ed25519 ${Buffer.from(request.publicBlob).toString("base64")}\n`,
      setup.owner,
    );
    await platform.writePrivate(
      config,
      grantConfig({ ...request, socket, identity, knownHosts, ...(platform.windows ? { windows: true } : {}) }),
      setup.owner,
    );
    return { socket, config, endsAt: request.endsAt, ...(setup.sshPath ? { ssh: setup.sshPath } : {}) };
  }

  /**
   * Ends a grant: its sign requests fail, its agent stops and its files go. A session that got the config file finds one
   * in its place that says that the access ended. An unknown id is ignored.
   */
  async close(grantId: string): Promise<void> {
    const grant = this.grants.get(grantId);
    if (!grant) return;
    this.grants.delete(grantId);
    // The table comes first: an agent that hears of the end must not find the grant again.
    this.deps.table.remove(grantId);
    this.deps.signs.fail(grantId, "the grant ended");
    if (!grant.own) return;
    const { agent, folder } = grant.own;
    await agent.stop();
    // The folder of the instance stays.
    await Promise.all(GRANT_SUFFIXES.map((suffix) => removeQuietly(grantFilePath(folder, grantId, suffix))));
    if (grant.handedOut && !this.deps.platform.windows) await this.leaveNote(grantId, grant.targetId, grant.own);
  }

  /** Writes the config file that says that the grant ended. A failure is ignored: the session then misses the reason. */
  private async leaveNote(
    grantId: string,
    targetId: string,
    { folder, owner }: { folder: string; owner?: Owner },
  ): Promise<void> {
    const path = grantFilePath(folder, grantId, ".config");
    await this.deps.platform.writePrivate(path, endedConfig(targetId), owner).catch(() => {});
    this.ended.push(path);
    for (const old of this.ended.splice(0, this.ended.length - MAX_ENDED)) await removeQuietly(old);
  }

  /** Ends every grant. Every waiting sign request and every login that waits for the owner fails first. */
  async reset(): Promise<void> {
    const reason = "the node was reset";
    this.deps.table.clear();
    this.deps.signs.fail(undefined, reason);
    this.deps.broker.failConnects(reason);
    await Promise.all([...this.grants.keys()].map((grantId) => this.close(grantId)));
  }

  /** Runs `ssh` with the config file of a grant. 404 for an unknown grant, and 409 for a grant that has no files. */
  async probe(grantId: string): Promise<{ code: number; stderr: string }> {
    const grant = this.grants.get(grantId);
    if (!grant) throw new NodeGrantError(404, "no such grant");
    if (!grant.own) throw new NodeGrantError(409, "the grant has no config file");
    return await this.deps.probe(grantFilePath(grant.own.folder, grantId, ".config"), grant.targetId);
  }

  /**
   * Runs one command of the provisioner script through a maintenance grant, with the files and the agent of that grant
   * only. 400 for a command that the script does not have, 404 for an unknown grant and 409 for a grant of an instance.
   */
  async run(grantId: string, command: string): Promise<SshRun> {
    if (parseCommand(command) === undefined) throw new NodeGrantError(400, "the command is not valid");
    const grant = this.grants.get(grantId);
    if (!grant) throw new NodeGrantError(404, "no such grant");
    if (!grant.maintenance || !grant.own) throw new NodeGrantError(409, "the grant is not a maintenance grant");
    const config = grantFilePath(grant.own.folder, grantId, ".config");
    return await this.deps.runSsh(config, grant.targetId, command, RUN_TIMEOUT_MS);
  }

  /** Settles a sign request: 404 for an unknown id, then 400 for a signature that is not 64 bytes. */
  settleSign(signId: string, outcome: SignOutcome): void {
    const { signs } = this.deps;
    if (!signs.has(signId)) throw new NodeGrantError(404, "no such sign request");

    if ("error" in outcome) {
      signs.reject(signId, outcome.error, outcome.code);
      return;
    }

    if (outcome.signature.length !== SIGNATURE_LEN)
      throw new NodeGrantError(400, "signature must be 64 bytes in base64");
    signs.resolve(signId, new Uint8Array(outcome.signature));
  }
}
