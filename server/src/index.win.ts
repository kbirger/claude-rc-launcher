import { existsSync, readFileSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { generateSecret } from "./auth/node";
import { loadConfigFile, resolveConfigPath } from "./config/file";
import type { Config } from "./config/parse";
import { startNode } from "./nodemain";
import {
  checkServiceAccount,
  confirmPendingUpdate,
  UPDATE_EXIT_CODE,
  windowsDataDir,
  WINDOWS_CONFIG_DEFAULTS,
  windowsDriver,
} from "./platform/windows";
import { VERSION } from "./shared/version";

// The Windows node. Only this file imports ./platform/windows, so the Linux binaries never contain the Windows
// instance, token, update, account and SSH code. The folder has one entry, platform/windows/index.ts. The Windows SSH
// files are platform/windows/ssh.ts and WindowsGrantPlatform.ts. windowsDriver builds the Windows parts of the node.
// This file keeps the exit code, the shutdown, the restore of the saved instances and the confirmation of an update.

if (process.argv.includes("--version")) {
  console.log(`claude-rc-launcher ${VERSION}`);
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(0);
}

if (process.argv[2] === "gen-secret") {
  const { secret, sha256 } = generateSecret();
  console.log(`secret: ${secret}`);
  console.log(`sha256: ${sha256}`);
  console.log("# Hub: put the secret in a file and reference it as hosts[].auth.secret_file.");
  console.log("# Node: add the sha256 as a [[node_auth.secret]] entry. Never put the secret on the node.");
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(0);
}

let cfg: Config;

try {
  cfg = loadConfigFile(resolveConfigPath(process.argv, process.env, join(windowsDataDir(), "config.toml")), {
    defaults: WINDOWS_CONFIG_DEFAULTS,
  });
  checkServiceAccount(cfg.serviceUser, userInfo().username);
} catch (caught) {
  console.error(caught instanceof Error ? caught.message : String(caught));
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(1);
}

console.log(`claude-rc-launcher ${VERSION} (Windows node), running as ${userInfo().username}`);

const { node: nodeConfig } = cfg;
if (!nodeConfig) throw new Error("the configuration has no node section");

// After an update the agent ends itself with a non-zero code, so that WinSW starts the new binary
// (see platform/windows/update.ts).
const driver = windowsDriver(cfg, {
  // Wait a moment so that the answer to the update request is sent first.
  exitForUpdate: () => void setTimeout(() => void shutdown(UPDATE_EXIT_CODE), 2000),
});
const { instances } = driver;

let running: { stop(): void } | undefined;
let closing = false;

const shutdown = async (code = 0) => {
  if (closing) return;
  closing = true;
  running?.stop();
  await instances.close();
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(code);
};

const dataDir = nodeConfig.tls.stateDir;

try {
  running = await startNode(cfg, { driver });
  const restored = await instances.restore();
  if (restored > 0) console.log(`started ${restored} instance${restored === 1 ? "" : "s"} from the saved list`);
  confirmPendingUpdate({
    dataDir,
    version: VERSION,
    exists: existsSync,
    readFile: (path) => readFileSync(path),
    remove: (path) => {
      rmSync(path, { force: true });
    },
    after: (ms, fn) => void setTimeout(fn, ms),
    log: (line) => {
      console.log(line);
    },
  });
} catch (caught) {
  console.error(`startup failed: ${(caught as Error).message}`);
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(1);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
