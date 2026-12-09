import type { Hono } from "hono";
import { KeyedQueue } from "../shared/KeyedQueue";
import { createLocalSsh } from "../ssh/api/local";
import type { LocalSsh, LocalSshOptions } from "../ssh/api/local";
import { sshManagedApi, sshNodeApi, unsupportedSshApi } from "../ssh/api/node";
import { keyscanDefault, probeDefault } from "../ssh/node/commands";
import { ManagedKeyInstaller } from "../ssh/node/ManagedKeyInstaller";
import { NodeGrantManager } from "../ssh/node/NodeGrantManager";
import { PendingSigns } from "../ssh/node/PendingSigns";
import type { NodeSsh, NodeSshFactory, SshManagedRoutes, SshNodeOptions } from "../ssh/node/types";

const DEFAULT_SIGN_TIMEOUT_MS = 10_000;

/** The grant routes of a node, on a grant manager of their own. */
export function sshGrantRouter(options: SshNodeOptions) {
  const { dir, events, broker } = options;
  const signTimeoutMs = options.signTimeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS;
  const grants = new NodeGrantManager({
    dir,
    broker,
    signs: new PendingSigns(events, signTimeoutMs),
    platform: options.grantPlatform,
    createAgent: options.createAgent,
    probe: options.probe ?? probeDefault,
    signTimeoutMs,
    ...(options.chown ? { chown: options.chown } : {}),
  });

  return sshNodeApi({ grants, broker, keyscan: options.keyscan ?? keyscanDefault });
}

/** The managed target routes. They have no defaults: the wiring of the platform gives each part. */
export function sshManagedRouter({ runAs, hostKeyFile, sshdReads }: SshManagedRoutes) {
  return sshManagedApi({
    installer: new ManagedKeyInstaller({ runAs, hostKeyFile, sshdReads, queue: new KeyedQueue() }),
  });
}

/** The routes under `/ssh` of a node, also of the host `local` of a hub. */
export function mountSshRoutes(
  api: Hono,
  { sshManaged, ssh }: { sshManaged?: SshManagedRoutes; ssh?: SshNodeOptions },
) {
  // The managed routes come first. A path they do not know falls through to the grant router.
  if (sshManaged) api.route("/ssh", sshManagedRouter(sshManaged));
  if (ssh) api.route("/ssh", sshGrantRouter(ssh));
  else api.route("/ssh", unsupportedSshApi());
}

/** The SSH wiring of the host `local` of a hub, with the same SSH routes as a node has. */
export function localSsh(options: Omit<LocalSshOptions, "mountRoutes"> & { nodeSsh: NodeSshFactory }): LocalSsh {
  return createLocalSsh({
    ...options,
    mountRoutes: (api: Hono, node: NodeSsh) => {
      mountSshRoutes(api, node);
    },
  });
}
