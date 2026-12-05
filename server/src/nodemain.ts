import type { MiddlewareHandler } from "hono";
import { createNodeApp } from "./app";
import { nodeAuth } from "./auth/node";
import type { Config, NodeConfig } from "./config/parse";
import { NodeEvents } from "./hosts/NodeEvents";
import { ensureNodeCert } from "./hosts/tls";
import type { DirOwner } from "./instances";
import { instanceCloner } from "./instances/cloner";
import { refreshDaemonUnits } from "./instances/daemonrefresh";
import type { PlatformDriver } from "./platform/driver";
import { withLongUpdates } from "./serve";
import type { ServeLimits } from "./serve";
import { stopServer } from "./shared/sse";
import type { NodeSsh, NodeSshOptions } from "./ssh/node/types";

export interface NodeDeps {
  /** The parts that differ by operating system. The entry point of the platform builds it. */
  driver: PlatformDriver;
  limits?: ServeLimits;
  events?: NodeEvents;
  /**
   * The top folder for the SSH sockets and grant files. Default: `/run/claude-rc-ssh` on Linux, and the `ssh` folder in
   * the data folder on Windows. Tests give a temporary folder.
   */
  sshDir?: string;
  /** Puts the `ssh-access` skill into a home. Tests give one, because the default writes into a real home. */
  deploySkill?: NodeSshOptions["deploySkill"];
}

/** The `[tls]` and `[node_auth]` of the config. A node file without them, or without a name for the certificate, is refused. */
function requireNodeConfig(cfg: Config): NodeConfig {
  const node = cfg.node;
  if (cfg.mode !== "node" || !node) throw new Error("startNode needs mode = node with [tls] and [node_auth]");
  if (node.tls.names.length === 0) throw new Error("tls.names must list at least one DNS name or IP address");
  return node;
}

async function prepareCertificate(node: NodeConfig) {
  const cert = await ensureNodeCert({ dir: node.tls.stateDir, names: node.tls.names });
  console.log(`node certificate fingerprint sha256:${cert.fingerprintSha256}`);
  if (cert.created)
    console.log(`generated a new node certificate in ${node.tls.stateDir}; copy node-cert.pem to the hub's ca_file`);
  return cert;
}

/** The SSH routes, the managed target routes and the SSH link of each instance that opted in. */
function createNodeSsh(cfg: Config, deps: NodeDeps, events: NodeEvents): NodeSsh {
  const { driver } = deps;

  return driver.ssh({
    cfg,
    instances: driver.instances,
    events,
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
  });
}

/** The API of the node, and the SSH part that starts and stops with it. */
interface NodeParts {
  app: ReturnType<typeof createNodeApp>;
  sshNode: NodeSsh;
}

function composeNode(cfg: Config, deps: NodeDeps, auth: MiddlewareHandler, dirOwner: DirOwner | undefined): NodeParts {
  const { driver } = deps;
  const events = deps.events ?? new NodeEvents();
  const sshNode = createNodeSsh(cfg, deps, events);
  // One updater for the process: it holds the lock that refuses a second update while one runs.
  const update = driver.updater(events.hooks());
  const cloner = instanceCloner(cfg, driver.instances, driver.identityFor);
  const { backgroundPlatform } = driver;
  const definition = driver.definition?.bind(driver);

  const app = createNodeApp({
    cfg,
    instances: sshNode.instances,
    auth,
    dirOwner,
    update,
    clientVersions: driver.clientVersions,
    events,
    ...(definition ? { definition } : {}),
    ...(sshNode.ssh ? { ssh: sshNode.ssh } : {}),
    ...(sshNode.sudo ? { sudo: sshNode.sudo } : {}),
    sshUsable: sshNode.sshUsable,
    sshManaged: sshNode.sshManaged,
    ...(cloner ? { cloner } : {}),
    ...(backgroundPlatform ? { backgroundPlatform } : {}),
  });
  return { app, sshNode };
}

export async function startNode(
  cfg: Config,
  deps: NodeDeps,
): Promise<{ port: number; fingerprint: string; stop(): void }> {
  const node = requireNodeConfig(cfg);
  const cert = await prepareCertificate(node);

  const auth = nodeAuth({
    hubKeys: node.auth.hubKeys,
    selfFingerprint: "sha256:" + cert.fingerprintSha256,
    secretHashes: node.auth.secretHashes,
  });
  const dirOwner = await deps.driver.dirOwner();
  const { app, sshNode } = composeNode(cfg, deps, auth, dirOwner);
  await sshNode.start();
  // A daemon unit with an older text gets the text of today, in the background, so that it never delays the listener.
  const daemonRefresh = refreshDaemonUnits(deps.driver.instances);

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
      // The SSH parts stop after the refresh of the daemon units, which never rejects.
      void daemonRefresh.then(() => sshNode.stop());
    },
  };
}
