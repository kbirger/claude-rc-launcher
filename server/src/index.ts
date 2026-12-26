import { generateSecret } from "./auth/node";
import { authentikSetupMain } from "./authentik";
import { applyLocal, loadConfigFile, resolveConfigPath } from "./config/file";
import { ConfigError, isHubOnly } from "./config/parse";
import type { Config } from "./config/parse";
import { startHub } from "./hubmain";
import { runAsPolicyFor, withDefaultCeiling } from "./instances";
import { startNode } from "./nodemain";
import {
  elevateMain,
  LINUX_CONFIG_DEFAULTS,
  linuxDriver,
  linuxElevateInstaller,
  linuxHelperUpdate,
  linuxMachine,
  linuxSshdDropin,
  sshdDropinMain,
} from "./platform/linux";
import { currentActor } from "./roles";
import { runNudgeSend } from "./sessions/nudge";
import { exitWith } from "./shared/exit";
import { VERSION } from "./shared/version";

if (process.argv.includes("--version")) {
  console.log(`claude-rc-launcher ${VERSION}`);
  exitWith(0);
}

if (process.argv[2] === "nudge-send") {
  exitWith(await runNudgeSend(process.argv.slice(2), () => Bun.stdin.text()));
}

if (process.argv[2] === "gen-secret") {
  const { secret, sha256 } = generateSecret();
  console.log(`secret: ${secret}`);
  console.log(`sha256: ${sha256}`);
  console.log("# Hub: put the secret in a mode-600 file and reference it as hosts[].auth.secret_file.");
  console.log("# Node: add the sha256 as a [[node_auth.secret]] entry. Never put the secret on the node.");
  exitWith(0);
}

if (process.argv[2] === "authentik-setup") {
  exitWith(await authentikSetupMain(process.argv.slice(3), process.env));
}

if (process.argv[2] === "sshd-dropin") {
  exitWith(await sshdDropinMain(process.argv[3], { dropin: linuxSshdDropin("claude-rc-launcher sshd-dropin") }));
}

if (process.argv[2] === "elevate") {
  exitWith(
    await elevateMain(process.argv.slice(3), {
      installer: linuxElevateInstaller(),
      updateHelper: linuxHelperUpdate(),
    }),
  );
}

let cfg: Config;

try {
  cfg = applyLocal(
    loadConfigFile(resolveConfigPath(process.argv, process.env), { defaults: LINUX_CONFIG_DEFAULTS }),
    process.argv,
  );
} catch (caught) {
  if (caught instanceof ConfigError) {
    console.error(caught.message);
    exitWith(1);
  }

  throw caught;
}

let running: { stop(): void };

// A hub whose sessions run as its own account lets them read the hub key, which signs requests to every node.
const USER_SCOPE_HUB_WARNING =
  "warning: this hub runs in user scope, so its sessions run as the hub's own account and can read the hub key, " +
  "which every node trusts. Run sessions on a separate node instead (see docs/security.md).";

try {
  const machine = linuxMachine(cfg);
  // Without allowed_run_as, a root node keeps every account, as before the key existed. A non-root one runs as itself.
  const runCfg = withDefaultCeiling(cfg, machine.isRoot() ? "any" : [cfg.serviceUser]);
  const driver = linuxDriver(runCfg, machine, runAsPolicyFor(runCfg, currentActor));
  if (runCfg.mode === "hub" && runCfg.scope === "user" && !isHubOnly(runCfg)) console.warn(USER_SCOPE_HUB_WARNING);
  running = runCfg.mode === "node" ? await startNode(runCfg, { driver }) : await startHub(runCfg, { driver });
} catch (caught) {
  console.error(`startup failed: ${(caught as Error).message}`);
  exitWith(1);
}

const shutdown = () => {
  running.stop();
  // Leave a moment for the open streams to end cleanly.
  setTimeout(() => exitWith(0), 300);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
