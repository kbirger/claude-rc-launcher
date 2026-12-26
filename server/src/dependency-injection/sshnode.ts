import type { Hono } from "hono";
import type { Config } from "../config";
import { runAsPolicyFor } from "../instances";
import type { PlatformDriver } from "../platform/driver";
import { currentActor } from "../roles";
import { KeyedQueue } from "../shared/KeyedQueue";
import { createLocalSsh } from "../ssh/api/local";
import type { LocalSsh, LocalSshOptions } from "../ssh/api/local";
import { sshManagedApi, sshNodeApi, unsupportedSshApi } from "../ssh/api/node";
import { keyscanDefault, probeDefault } from "../ssh/node/commands";
import { ManagedKeyInstaller } from "../ssh/node/ManagedKeyInstaller";
import { NodeGrantManager } from "../ssh/node/NodeGrantManager";
import { PendingSigns } from "../ssh/node/PendingSigns";
import type { NodeSsh, NodeSshFactory, SshManagedRoutes, SshNodeOptions } from "../ssh/node/types";
import type { SshRunner } from "../ssh/sshrunner";

const DEFAULT_SIGN_TIMEOUT_MS = 10_000;

/**
 * The SSH factory of a driver, with the signers of the driver on the sudo routes. A driver without signers gives the
 * factory back unchanged.
 */
export function withSigners(driver: Pick<PlatformDriver, "ssh" | "elevateSigners">): NodeSshFactory {
  const { elevateSigners } = driver;
  if (!elevateSigners) return driver.ssh;

  return (options) => {
    const node = driver.ssh(options);

    return node.sudo ? { ...node, sudo: { ...node.sudo, signers: elevateSigners() } } : node;
  };
}

/** The grant routes of a node, on a grant manager of their own. `runSsh` runs the `ssh` of a maintenance grant. */
export function sshGrantRouter(options: SshNodeOptions, runSsh: SshRunner) {
  const { dir, events, broker } = options;
  const signTimeoutMs = options.signTimeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS;
  const grants = new NodeGrantManager({
    dir,
    broker,
    signs: new PendingSigns(events, signTimeoutMs),
    platform: options.grantPlatform,
    createAgent: options.createAgent,
    probe: options.probe ?? probeDefault,
    runSsh,
    signTimeoutMs,
    ...(options.chown ? { chown: options.chown } : {}),
  });

  return sshNodeApi({ grants, broker, keyscan: options.keyscan ?? keyscanDefault });
}

/** The accounts of a node, as the run-as policy reads them. */
type RunAsConfig = Pick<Config, "allowedRunAs" | "serviceUser">;

/**
 * The managed target routes. They have no defaults: the wiring of the platform gives each part. The run-as policy of the
 * sessions also decides which accounts can get a key line.
 */
export function sshManagedRouter(cfg: RunAsConfig, { runAs, hostKeyFile, sshdReads }: SshManagedRoutes) {
  return sshManagedApi({
    installer: new ManagedKeyInstaller({
      runAs,
      accounts: runAsPolicyFor(cfg, currentActor),
      hostKeyFile,
      sshdReads,
      queue: new KeyedQueue(),
    }),
  });
}

/** The routes under `/ssh` of a node, also of the host `local` of a hub. */
export function mountSshRoutes(
  api: Hono,
  parts: { cfg: RunAsConfig; sshManaged?: SshManagedRoutes; ssh?: SshNodeOptions; runSsh: SshRunner },
) {
  const { cfg, sshManaged, ssh, runSsh } = parts;
  // The managed routes come first. A path they do not know falls through to the grant router.
  if (sshManaged) api.route("/ssh", sshManagedRouter(cfg, sshManaged));
  if (ssh) api.route("/ssh", sshGrantRouter(ssh, runSsh));
  else api.route("/ssh", unsupportedSshApi());
}

/** The SSH wiring of the host `local` of a hub, with the same SSH routes as a node has. */
export function localSsh({
  runSsh,
  ...options
}: Omit<LocalSshOptions, "mountRoutes"> & { nodeSsh: NodeSshFactory; runSsh: SshRunner }): LocalSsh {
  return createLocalSsh({
    ...options,
    mountRoutes: (api: Hono, node: NodeSsh) => {
      mountSshRoutes(api, { ...node, cfg: options.cfg, runSsh });
    },
  });
}
