import type { Config } from "./config/parse";
import { assembleNode, loadNode } from "./dependency-injection/node";
import type { NodeDeps } from "./dependency-injection/node";
import type { Instances } from "./instances";
import { withLongUpdates } from "./serve";
import { installRxErrorLog } from "./shared/rxErrors";
import { stopServer } from "./shared/sse";

export type { NodeDeps } from "./dependency-injection/node";

export async function startNode<Backend extends Instances>(
  cfg: Config,
  deps: NodeDeps<Backend>,
): Promise<{ port: number; fingerprint: string; instances: Backend; stop(): void }> {
  installRxErrorLog((line) => {
    console.error(line);
  });
  const loaded = await loadNode(cfg, deps);
  const instances = deps.driver.instances();
  const { app, lifecycle } = assembleNode(loaded, { instances });
  await lifecycle.start();
  const { cert } = loaded;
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
    instances,
    stop: () => {
      stopServer(server, app);
      lifecycle.stop();
    },
  };
}
