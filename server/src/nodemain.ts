import { createNodeApp } from "./app";
import type { Updater } from "./app";
import { nodeAuth } from "./auth/node";
import type { Config } from "./config/parse";
import { NodeEvents } from "./hosts/NodeEvents";
import { ensureNodeCert } from "./hosts/tls";
import { serviceCloner } from "./instances/cloner";
import { bunRunner, InstanceService } from "./instances/InstanceService";
import type { Instances } from "./instances/InstanceService";
import { resolveDirOwner } from "./instances/owner";
import { withLongUpdates } from "./serve";
import type { ServeLimits } from "./serve";
import { LinuxBackground } from "./sessions";
import type { BackgroundPlatform } from "./sessions";
import { HostPlatform } from "./shared/HostPlatform";
import { stopServer } from "./shared/sse";
import { createNodeSsh } from "./ssh/node/wiring";
import type { NodeSshFactory, NodeSshOptions } from "./ssh/node/wiring";
import { realUpdateEnv } from "./updates/realupdate";
import { clientsOf, createClientVersions, createServiceUpdater } from "./updates/serviceupdate";
import type { ClientVersionsLookup } from "./updates/serviceupdate";
import type { DefinitionStatus } from "./win/definition";

export interface NodeDeps {
  instances?: Instances;
  update?: Updater;
  /** The client versions of this machine. A node on Windows passes its own lookup. */
  clientVersions?: ClientVersionsLookup;
  limits?: ServeLimits;
  events?: NodeEvents;
  definition?: () => DefinitionStatus | undefined;
  /** The platform pieces of background sessions. Default: Linux ones where the host has procfs, else none. */
  backgroundPlatform?: BackgroundPlatform;
  /**
   * The top folder for the SSH sockets and grant files. Default: `/run/claude-rc-ssh` on Linux, and the `ssh` folder in
   * the data folder on Windows. Tests give a temporary folder.
   */
  sshDir?: string;
  /** Builds the SSH parts of the node. Default: `createNodeSsh`, the Linux wiring. The Windows entry point gives its own. */
  ssh?: NodeSshFactory;
  /** Puts the `ssh-access` skill into a home. Tests give one, because the default writes into a real home. */
  deploySkill?: NodeSshOptions["deploySkill"];
}

export async function startNode(
  cfg: Config,
  deps: NodeDeps = {},
): Promise<{ port: number; fingerprint: string; stop(): void }> {
  const node = cfg.node;
  if (cfg.mode !== "node" || !node) throw new Error("startNode needs mode = node with [tls] and [node_auth]");
  if (node.tls.names.length === 0) throw new Error("tls.names must list at least one DNS name or IP address");

  const cert = await ensureNodeCert({ dir: node.tls.stateDir, names: node.tls.names });
  console.log(`node certificate fingerprint sha256:${cert.fingerprintSha256}`);
  if (cert.created)
    console.log(`generated a new node certificate in ${node.tls.stateDir}; copy node-cert.pem to the hub's ca_file`);

  const auth = nodeAuth({
    hubKeys: node.auth.hubKeys,
    selfFingerprint: "sha256:" + cert.fingerprintSha256,
    secretHashes: node.auth.secretHashes,
  });
  const dirOwner = await resolveDirOwner(cfg);
  const baseInstances = deps.instances ?? new InstanceService(cfg, bunRunner);
  const events = deps.events ?? new NodeEvents();
  // The SSH routes, the managed target routes and the SSH link of each instance that opted in.
  const createSsh = deps.ssh ?? createNodeSsh;
  const sshNode = createSsh({
    cfg,
    instances: baseInstances,
    events,
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
  });
  const instances = sshNode.instances;
  // One updater for the process: it holds the lock that refuses a second update while one runs.
  // The default machine is the Linux one. A node that passes both pieces never builds it.
  let update = deps.update;
  let clientVersions = deps.clientVersions;

  if (!update || !clientVersions) {
    const updateEnv = realUpdateEnv(cfg);
    update ??= createServiceUpdater(updateEnv, events.hooks());
    clientVersions ??= createClientVersions(updateEnv, { clients: () => clientsOf(updateEnv) });
  }

  const cloner = serviceCloner(cfg, baseInstances, dirOwner);
  const backgroundPlatform =
    deps.backgroundPlatform ?? (HostPlatform.current().procfs ? new LinuxBackground() : undefined);
  const app = createNodeApp({
    cfg,
    instances,
    auth,
    dirOwner,
    update,
    clientVersions,
    events,
    ...(deps.definition ? { definition: deps.definition } : {}),
    ...(sshNode.ssh ? { ssh: sshNode.ssh } : {}),
    sshUsable: sshNode.sshUsable,
    sshManaged: sshNode.sshManaged,
    ...(cloner ? { cloner } : {}),
    ...(backgroundPlatform ? { backgroundPlatform } : {}),
  });
  await sshNode.start();
  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.host,
    maxRequestBodySize: 1024 * 1024,
    tls: { cert: cert.certPem, key: cert.keyPem },
    fetch: withLongUpdates(app, deps.limits?.updateIdleTimeout),
    ...(deps.limits?.idleTimeout ? { idleTimeout: deps.limits.idleTimeout } : {}),
  });
  console.log(`node "${cfg.name}" listening on https://${cfg.host}:${server.port}`);
  const { port } = server;
  if (port === undefined) throw new Error("the node server did not get a port");
  return {
    port,
    fingerprint: cert.fingerprintSha256,
    stop: () => {
      stopServer(server, app);
      void sshNode.stop();
    },
  };
}
