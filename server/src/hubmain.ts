import type { Config } from "./config/parse";
import { assembleHub, loadHub } from "./dependency-injection/hub";
import type { HubDeps, HubParts, LoadedHub } from "./dependency-injection/hub";
import { sudoEnabled } from "./dependency-injection/sudo";
import { withLongUpdates } from "./serve";
import { installRxErrorLog } from "./shared/rxErrors";
import { stopServer } from "./shared/sse";

export { buildHostClients, presenceLogger } from "./dependency-injection/hosts";
export type { HubDeps } from "./dependency-injection/hub";
export { sshHostClient } from "./dependency-injection/ssh";
export { stepWriter } from "./dependency-injection/updates";

function announceSudo(cfg: Config): void {
  if (sudoEnabled(cfg)) console.log("sudo approval: enabled");
  else if (cfg.sudo)
    console.warn("sudo approval: devices only (public_url is empty, so there is no redirect address for authentik)");
  else console.log("sudo approval: devices only (no [sudo] table in the configuration, so no authentik)");
}

function announceListening(port: number | undefined, { cfg, hosts }: LoadedHub, { cli }: HubParts): void {
  console.log(`listening on ${cfg.host}:${port}`);
  console.log(`public URL: ${cfg.publicUrl}`);
  const listed = hosts.list();
  if (listed.length)
    console.log(`hosts: ${listed.map((hostEntry) => `${hostEntry.host.id} (${hostEntry.host.url})`).join(", ")}`);
  announceLogins(cli);
  announceSudo(cfg);
}

function announceLogins(cli: HubParts["cli"]): void {
  if (!cli) return;
  if (!("hubLogin" in cli)) console.log("cli login: enabled");
  if ("hubLogin" in cli || ("appLogin" in cli && cli.appLogin)) console.log("app login: enabled");
}

export async function startHub(cfg: Config, deps: HubDeps): Promise<{ port: number; stop(): void }> {
  installRxErrorLog((line) => {
    console.error(line);
  });
  if (cfg.mode !== "hub") throw new Error("startHub needs mode = hub");
  const loaded = await loadHub(cfg, deps);
  const parts = assembleHub(loaded);
  const { app, lifecycle } = parts;
  await lifecycle.start();

  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.host,
    fetch: withLongUpdates(app, deps.limits?.updateIdleTimeout),
    ...(deps.limits?.idleTimeout ? { idleTimeout: deps.limits.idleTimeout } : {}),
  });
  announceListening(server.port, loaded, parts);
  const { port } = server;
  if (port === undefined) throw new Error("the hub server did not get a port");

  return {
    port,
    stop: () => {
      lifecycle.stop();
      stopServer(server, app);
    },
  };
}
