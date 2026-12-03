import { createNodeApp } from "./app";
import { nodeAuth } from "./auth/node";
import type { Config } from "./config/parse";
import { NodeEvents } from "./hosts/NodeEvents";
import { ensureNodeCert } from "./hosts/tls";
import { instanceCloner } from "./instances/cloner";
import { refreshDaemonUnits } from "./instances/daemonrefresh";
import type { PlatformDriver } from "./platform/driver";
import { withLongUpdates } from "./serve";
import type { ServeLimits } from "./serve";
import { stopServer } from "./shared/sse";
import type { NodeSshOptions } from "./ssh/node/types";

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

export async function startNode(
  cfg: Config,
  deps: NodeDeps,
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
  const { driver } = deps;
  const dirOwner = await driver.dirOwner();
  const baseInstances = driver.instances;
  const events = deps.events ?? new NodeEvents();
  // The SSH routes, the managed target routes and the SSH link of each instance that opted in.
  const sshNode = driver.ssh({
    cfg,
    instances: baseInstances,
    events,
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
  });
  const instances = sshNode.instances;
  // One updater for the process: it holds the lock that refuses a second update while one runs.
  const update = driver.updater(events.hooks());
  const cloner = instanceCloner(cfg, baseInstances, driver.identityFor);
  const { backgroundPlatform } = driver;
  const definition = driver.definition?.bind(driver);
  const app = createNodeApp({
    cfg,
    instances,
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
  await sshNode.start();
  // A daemon unit with an older text gets the text of today, in the background, so that it never delays the listener.
  const daemonRefresh = refreshDaemonUnits(baseInstances);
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
