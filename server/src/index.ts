import { generateSecret } from "./auth/node";
import { authentikSetupMain } from "./authentik";
import { applyLocal, loadConfigFile, resolveConfigPath } from "./config/file";
import { ConfigError } from "./config/parse";
import type { Config } from "./config/parse";
import { startHub } from "./hubmain";
import { startNode } from "./nodemain";
import { elevateMain, LINUX_CONFIG_DEFAULTS, linuxDriver, sshdDropinMain } from "./platform/linux";
import { runNudgeSend } from "./sessions/nudge";
import { VERSION } from "./shared/version";

if (process.argv.includes("--version")) {
  console.log(`claude-rc-launcher ${VERSION}`);
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(0);
}

if (process.argv[2] === "nudge-send") {
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(await runNudgeSend(process.argv.slice(2), () => Bun.stdin.text()));
}

if (process.argv[2] === "gen-secret") {
  const { secret, sha256 } = generateSecret();
  console.log(`secret: ${secret}`);
  console.log(`sha256: ${sha256}`);
  console.log("# Hub: put the secret in a mode-600 file and reference it as hosts[].auth.secret_file.");
  console.log("# Node: add the sha256 as a [[node_auth.secret]] entry. Never put the secret on the node.");
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(0);
}

if (process.argv[2] === "authentik-setup") {
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(await authentikSetupMain(process.argv.slice(3), process.env));
}

if (process.argv[2] === "sshd-dropin") {
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(await sshdDropinMain(process.argv[3]));
}

if (process.argv[2] === "elevate") {
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(await elevateMain(process.argv.slice(3)));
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
    // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
    process.exit(1);
  }

  throw caught;
}

let running: { stop(): void };

try {
  const driver = linuxDriver(cfg);
  running = cfg.mode === "node" ? await startNode(cfg, { driver }) : await startHub(cfg, { driver });
} catch (caught) {
  console.error(`startup failed: ${(caught as Error).message}`);
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(1);
}

const shutdown = () => {
  running.stop();
  // Leave a moment for the open streams to end cleanly.
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  setTimeout(() => process.exit(0), 300);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
