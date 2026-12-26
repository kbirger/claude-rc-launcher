import path from "node:path";
import { isHubOnly } from "../config/parse";
import type { Config } from "../config/parse";
import { onError } from "../fallbacks";
import type { HostRegistry } from "../hosts/HostRegistry";
import type { NodeInstanceLister } from "../hosts/NodeInstanceLister";
import { LOCAL_HOST } from "../shared/hostid";
import { localHostClient } from "../ssh/api/local";
import { sudoLocalRouter } from "../sudo/api/local";
import { sudoDiscover, sudoExchange } from "../sudo/hub/openid";
import { SudoChangeService } from "../sudo/hub/SudoChangeService";
import { SudoDeviceStore } from "../sudo/hub/SudoDeviceStore";
import { SudoService } from "../sudo/hub/SudoService";
import { audit } from "./audit";
import { pushToAdmins } from "./push";
import { sshHostClient } from "./ssh";
import type { ServiceWiring } from "./ssh";

/**
 * Sudo approval on authentik's page. It needs the `[sudo]` table and `public_url` for the redirect. Without them a hub
 * with `public_url` still takes device tickets (`sudoAccessLink`), and a hub with neither refuses every request.
 */
export function sudoEnabled(cfg: Config): boolean {
  return cfg.sudo !== undefined && cfg.publicUrl !== "";
}

/** The page where the owner approves a request with a device: `<public_url>/access`. None without `public_url`. */
export function sudoAccessLink(cfg: Config): Pick<ConstructorParameters<typeof SudoService>[0], "accessLink"> {
  return cfg.publicUrl === "" ? {} : { accessLink: `${cfg.publicUrl.replace(/\/+$/, "")}/access` };
}

function sudoOidcOptions(cfg: Config): Pick<ConstructorParameters<typeof SudoService>[0], "oidc"> {
  if (!cfg.sudo || !sudoEnabled(cfg)) return {};

  return {
    oidc: {
      redirectUri: `${cfg.publicUrl.replace(/\/+$/, "")}/sudo/callback`,
      discover: sudoDiscover(cfg.sudo),
      exchange: sudoExchange,
    },
  };
}

/** The display name of a host id: the hub's own name for `local`. An unknown host shows its id. */
function hostNameOf(cfg: Config, hosts: HostRegistry) {
  return (hostId: string) => (hostId === LOCAL_HOST ? cfg.name : (hosts.get(hostId)?.host.name ?? hostId));
}

/** The node and the instance name that a sudo page shows. An unknown node or instance shows its id. */
function sudoNames(cfg: Config, hosts: HostRegistry, lister: NodeInstanceLister) {
  const hostName = hostNameOf(cfg, hosts);

  return async (nodeId: string, instanceId: string) => {
    const node = hostName(nodeId);
    const list = (await lister.list(nodeId)) ?? [];

    return { node, instance: list.find((item) => item.id === instanceId)?.name ?? instanceId };
  };
}

export interface HubSudo {
  service: SudoService;
  /** The enrolled devices and the device changes. */
  changes: SudoChangeService;
  /** Reads the device store, asks the nodes for their signers and starts the retries of the device changes. */
  start: () => Promise<void>;
  stop: () => void;
}

export function createHubSudo(wiring: ServiceWiring): HubSudo {
  const { cfg, hosts, push, localSsh, lister } = wiring;
  const local = localSsh.sudo ? localHostClient(sudoLocalRouter(localSsh.sudo, onError)) : undefined;
  const client = (hostId: string) => sshHostClient(hostId, local, (id) => hosts.get(id)?.client);

  // The two services know each other only through these closures: a change waits for authentik's page in the
  // sudo service, and the sudo service gives the ID token of a change back to the change service.
  const changes: SudoChangeService = new SudoChangeService({
    store: new SudoDeviceStore(path.join(cfg.stateDir, "sudo")),
    client,
    hostIds: () => [...(isHubOnly(cfg) ? [] : [LOCAL_HOST]), ...hosts.list().map((entry) => entry.host.id)],
    approvals: {
      addChange: (entry) => {
        service.addChange(entry);
      },
      endChange: (id, reason) => {
        service.endChange(id, reason);
      },
    },
    push: pushToAdmins(push),
    hostName: hostNameOf(cfg, hosts),
    audit,
  });
  const service: SudoService = new SudoService({
    ...sudoOidcOptions(cfg),
    ...sudoAccessLink(cfg),
    // A node whose helper has no authentik takes only device tickets. An unknown node is not marked.
    deviceOnly: (hostId) => changes.signers()[hostId]?.authentik === false,
    // Without authentik, a node with no device signer could never take a ticket: its requests are refused at once.
    acceptsDevices: (hostId) => (changes.signers()[hostId]?.devices ?? 0) > 0,
    client,
    names: sudoNames(cfg, hosts, lister),
    push: pushToAdmins(push),
    approveChange: (id, ticket) => changes.approve(id, ticket),
    onChangeEnded: (id, reason) => {
      void changes.approvalEnded(id, reason);
    },
    audit,
  });

  return {
    service,
    changes,
    start: () => changes.start(),
    stop: () => {
      changes.stop();
      // Every waiting request is rejected, so that no session waits for a hub that is gone.
      service.stop();
    },
  };
}
