import type { Config } from "../config/parse";
import { onError } from "../fallbacks";
import type { HostRegistry } from "../hosts/HostRegistry";
import type { NodeInstanceLister } from "../hosts/NodeInstanceLister";
import { LOCAL_HOST } from "../shared/hostid";
import { localHostClient } from "../ssh/api/local";
import { sudoLocalRouter } from "../sudo/api/local";
import { sudoDiscover, sudoExchange } from "../sudo/hub/openid";
import { SudoService } from "../sudo/hub/SudoService";
import { audit } from "./audit";
import { sshHostClient } from "./ssh";
import type { ServiceWiring } from "./ssh";

/** Sudo approval. It needs the `[sudo]` table and `public_url` for the redirect. Without them every request is refused. */
export function sudoEnabled(cfg: Config): boolean {
  return cfg.sudo !== undefined && cfg.publicUrl !== "";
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

/** The node and the instance name that a sudo page shows. An unknown node or instance shows its id. */
function sudoNames(cfg: Config, hosts: HostRegistry, lister: NodeInstanceLister) {
  return async (nodeId: string, instanceId: string) => {
    const node = nodeId === LOCAL_HOST ? cfg.name : (hosts.get(nodeId)?.host.name ?? nodeId);
    const list = (await lister.list(nodeId)) ?? [];

    return { node, instance: list.find((item) => item.id === instanceId)?.name ?? instanceId };
  };
}

export interface HubSudo {
  service: SudoService;
  stop: () => void;
}

export function createHubSudo(wiring: ServiceWiring): HubSudo {
  const { cfg, hosts, push, localSsh, localEvents, lister } = wiring;
  const local = localSsh.sudo ? localHostClient(sudoLocalRouter(localSsh.sudo, onError)) : undefined;

  const service = new SudoService({
    ...sudoOidcOptions(cfg),
    client: (hostId) => sshHostClient(hostId, local, (id) => hosts.get(id)?.client),
    names: sudoNames(cfg, hosts, lister),
    push: (message) => push.send(message),
    audit,
  });

  // The events of the local broker go straight to the service, as the events of a node stream do.
  const offLocalEvents = localSsh.sudo
    ? localEvents.subscribe((event) => {
        const { type, ...data } = event;
        // Every `sudo.` event, as the node watcher forwards them. The service ignores a name that it does not know.
        if (type.startsWith("sudo.")) service.onNodeEvent(LOCAL_HOST, type, data);
      })
    : () => {};

  return {
    service,
    stop: () => {
      // Every waiting request is rejected, so that no session waits for a hub that is gone.
      service.stop();
      offLocalEvents();
    },
  };
}
