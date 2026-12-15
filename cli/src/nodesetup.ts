import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import UNIT_TEXT from "../../deploy/claude-rc-launcher.service" with { type: "text" };
import { HOST_ID_RE } from "../../server/src/shared/hostid";
import {
  downloadAsset,
  installWithBackup,
  restorePrevious,
  ReleaseError,
  sha256,
} from "../../server/src/updates/release";
import type { ReleaseIo } from "../../server/src/updates/release";
import type { Flags } from "./args";
import { ExitError } from "./creds";
import type { HubClient } from "./hub";
import { nodeFlags, renderNodeConfig, urlHost, requireHubKeys } from "./nodecmd";
import type { NodeFlags } from "./nodecmd";

/** The same file as `deploy/claude-rc-launcher.service`, compiled into the CLI. */
export const UNIT: string = UNIT_TEXT;

const NAME = "claude-rc-launcher";
const BIN = `/usr/local/bin/${NAME}`;
const CONFIG_DIR = "/etc/claude-rc-launcher";
const CONFIG = `${CONFIG_DIR}/config.toml`;
const UNIT_PATH = `/etc/systemd/system/${NAME}.service`;
const STATE_DIR = "/var/lib/claude-rc-launcher";
const CERT = `${STATE_DIR}/node-cert.pem`;
const HEALTH_WAIT_MS = 30_000;
const STAY_ACTIVE_MS = 2_000;
/** The time limit of the sshd drop-in call. The real call ends in well under a second. */
const SSHD_DROPIN_TIMEOUT_S = 20;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** Waits until the node service is active and stays active for a moment. `false` when that does not happen within 30 seconds. */
export async function waitForActive(sys: Sys): Promise<boolean> {
  const isActive = () => sys.run(["systemctl", "is-active", NAME]).code === 0;
  const deadline = sys.now() + HEALTH_WAIT_MS;

  while (sys.now() < deadline) {
    if (isActive()) {
      await sys.sleep(STAY_ACTIVE_MS);
      if (isActive()) return true;
    } else {
      await sys.sleep(500);
    }
  }

  return false;
}

/** Everything that touches the machine, so that tests can run the whole flow without root or systemd. */
export interface Sys {
  platform: string;
  arch: string;
  /** The path of the running executable. */
  execPath?: string;
  isRoot: () => boolean;
  hasCommand: (name: string) => boolean;
  localAddresses: () => string[];
  exists: (path: string) => boolean;
  /** Whether the current user can create and replace files in this directory. */
  writable?: (dir: string) => boolean;
  /** Runs a command without sudo. A command that runs longer than `timeoutMs` is killed and counts as a failure. */
  run: (args: string[], opts?: { timeoutMs?: number }) => { code: number; stdout: string; stderr?: string };
  /** Runs a command with sudo (without it, for root). Input goes to stdin. */
  sudo: (args: string[], input?: string | Uint8Array) => Result;
  readFile: (path: string) => Uint8Array;
  writeTemp: (name: string, data: Uint8Array) => string;
  removeTemp: (path: string) => void;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** The command line that runs `args` as root: through sudo, unless this user is root. */
const asRoot = (args: string[]): string[] => (process.getuid?.() === 0 ? args : ["sudo", ...args]);

export const hostSys: Sys = {
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  isRoot: () => process.getuid?.() === 0,
  hasCommand: (name) => Bun.which(name) !== null,
  localAddresses: () =>
    Object.values(os.networkInterfaces()).flatMap((item) =>
      (item ?? []).map((networkInterfaceInfo) => networkInterfaceInfo.address),
    ),
  exists: (file) => existsSync(file),
  writable(dir) {
    try {
      accessSync(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  run(args, opts) {
    const spawnSyncReturns = spawnSync(args[0], args.slice(1), {
      encoding: "utf8",
      ...(opts?.timeoutMs ? { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const } : {}),
    });
    // Node leaves the output null when the command did not start, although the types say string.
    const output: { stdout: string | null; stderr: string | null } = spawnSyncReturns;
    return {
      code: spawnSyncReturns.status ?? 1,
      stdout: output.stdout ?? "",
      stderr: spawnSyncReturns.error ? spawnSyncReturns.error.message : (output.stderr ?? ""),
    };
  },
  sudo(args, input) {
    const argv = asRoot(args);
    const spawnSyncReturns = spawnSync(argv[0], argv.slice(1), {
      ...(input !== undefined ? { input } : {}),
      encoding: "utf8",
      stdio: [input !== undefined ? "pipe" : "inherit", "pipe", "inherit"],
    });
    if (spawnSyncReturns.error) return { code: 127, stdout: "", stderr: spawnSyncReturns.error.message };
    const output: { stdout: string | null } = spawnSyncReturns;
    return { code: spawnSyncReturns.status ?? 1, stdout: output.stdout ?? "", stderr: "" };
  },
  readFile: (file) => readFileSync(file),
  writeTemp(name, data) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "claude-rc-setup-"));
    const file = path.join(dir, name);
    writeFileSync(file, data, { mode: 0o600 });
    return file;
  },
  removeTemp(item) {
    const dir = path.dirname(item);
    if (path.basename(dir).startsWith("claude-rc-setup-")) rmSync(dir, { recursive: true, force: true });
  },
  fetch: globalThis.fetch,
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
};

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
export { sha256 };

/** The release code's view of `Sys`: every command runs through sudo. */
const sudoIo = (sys: Sys): ReleaseIo => ({
  fetch: sys.fetch,
  run: (args) => {
    const result = sys.sudo(args);
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  },
  writeTemp: sys.writeTemp,
  removeTemp: sys.removeTemp,
});

export const releaseCpu = (sys: Sys) => (sys.arch === "x64" ? "x64" : sys.arch === "arm64" ? "arm64" : undefined);

/**
 * The binary for `node setup`, `node update` and `update`: the `--binary` file, or the release asset (for example
 * `claude-rc-linux-x64`) after its SHA256SUMS check.
 */
export async function obtainBinary(
  sys: Sys,
  flags: Flags,
  asset: string,
  out: (value: string) => void,
): Promise<Uint8Array> {
  if (flags.binary) return sys.readFile(flags.binary);
  out(`downloading ${asset} (${flags.release ?? "latest release"})`);

  try {
    return await downloadAsset(sys, asset, flags.release);
  } catch (error) {
    if (error instanceof ReleaseError) throw new ExitError(error.message, 1);
    throw error;
  }
}

const SETUP_USAGE =
  "usage: claude-rc node setup --listen <address> [--hub <url>] [--name <n>] [--id <id>] [--port <n>] [--names <a,b>] [--roots </a,/b>] [--service-user <user>] [--url <https-url>] [--binary <file>] [--release <tag>] [--force] [--no-sshd] [--interactive] [--sudo --sudo-user <u>... [--sudo-issuer <url> --sudo-client-id <id> --sudo-approver <u>... --sudo-key-fingerprint <hex>|--sudo-key-file <file>] [--sudo-device-key <file> --sudo-device-fingerprint <hex> [--sudo-device-name <text>]]... [--sudo-fix-sudoers]]";

/** What the checks of `node setup` found out. Nothing on the machine has changed when this exists. */
interface SetupPlan {
  nf: NodeFlags;
  /** The arguments of `elevate install`, when `--sudo` is given. */
  elevateArgs: string[] | undefined;
  cpu: "x64" | "arm64";
  url: string;
  origin: URL;
  id: string;
  /** True when the node service runs already (only with `--force`). */
  active: boolean;
}

/** This machine must be Linux with systemd and a CPU that has a release build. */
function checkMachine(sys: Sys): "x64" | "arm64" {
  if (sys.platform !== "linux")
    throw new ExitError(`node setup works on Linux with systemd only (this is ${sys.platform})`, 1);
  const cpu = releaseCpu(sys);
  if (!cpu)
    throw new ExitError(`unsupported CPU architecture: ${sys.arch}. Use --binary with a build for this machine`, 1);
  if (!sys.hasCommand("systemctl"))
    throw new ExitError("systemctl was not found. The node runs as a systemd service", 1);
  return cpu;
}

/** A wildcard address needs `--url`. Any other address must belong to this machine. */
function checkListenAddress(sys: Sys, listen: string, url: string | undefined): void {
  const wildcard = listen === "0.0.0.0" || listen === "::";
  if (wildcard && !url)
    throw new ExitError(
      "--url is required when --listen is a wildcard address: the https URL that the hub will use for this node",
      1,
    );
  if (wildcard || sys.localAddresses().includes(listen)) return;
  const ipv4 = sys
    .localAddresses()
    .filter((localAddress) => !localAddress.includes(":"))
    .slice(0, 8)
    .join(", ");
  throw new ExitError(`${listen} is not an address of this machine (its IPv4 addresses: ${ipv4})`, 1);
}

/** The origin that the hub will use for this node: an https URL without a path. */
function parseNodeUrl(url: string): URL {
  let origin: URL;

  try {
    origin = new URL(url);
  } catch {
    throw new ExitError(`--url is not a valid URL: ${url}`, 1);
  }

  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash || origin.username)
    throw new ExitError(
      `--url must be an https:// origin without a path (for example https://10.0.0.5:8443): ${url}`,
      1,
    );
  return origin;
}

/** The host id of the node: `--id`, or a short form of `--name` or of the host name. */
function hostIdOf(flags: Flags): string {
  const id = flags.id ?? slug(flags.name ?? os.hostname());
  if (HOST_ID_RE.test(id) && id !== "local") return id;
  throw new ExitError(
    `the host id ${JSON.stringify(id)} is not valid: use --id with lower-case letters, digits and hyphens (up to 32)`,
    1,
  );
}

/** A machine that has the files or the service of a node is refused without `--force`. Returns whether the service runs. */
function checkNotSetUp(sys: Sys, flags: Flags): boolean {
  const present = [CONFIG, UNIT_PATH].filter((file) => sys.exists(file));
  const active = sys.run(["systemctl", "is-active", NAME]).code === 0;
  if ((present.length === 0 && !active) || flags.force) return active;
  const what = [...present, ...(active ? [`a running ${NAME} service`] : [])].join(", ");
  throw new ExitError(
    `this machine is already set up (${what}). Use --force to replace it. Old files are kept as .bak`,
    1,
  );
}

/** Runs every check of `node setup`, in order, before the hub is asked and before anything changes. */
function planSetup(sys: Sys, flags: Flags): SetupPlan {
  const nf = nodeFlags(flags, SETUP_USAGE, urlHost(flags.url));
  const elevateArgs = sudoElevateArgs(flags);
  const cpu = checkMachine(sys);
  checkListenAddress(sys, nf.listen, flags.url);
  const url = flags.url ?? `https://${nf.listen}:${nf.port}`;
  const origin = parseNodeUrl(url);
  if (nf.serviceUser && sys.run(["id", "-u", nf.serviceUser]).code !== 0)
    throw new ExitError(`the user ${nf.serviceUser} does not exist on this machine`, 1);
  const id = hostIdOf(flags);
  return { nf, elevateArgs, cpu, url, origin, id, active: checkNotSetUp(sys, flags) };
}

/** The privileged part of `node setup`: the files, the service and the wait for its first good answer. */
class NodeInstaller {
  constructor(
    private readonly sys: Sys,
    private readonly out: (line: string) => void,
  ) {}

  /** Runs a command through sudo. A failure names the step. */
  private privileged(args: string[], what: string, input?: string | Uint8Array): Result {
    const result = this.sys.sudo(args, input);
    if (result.code !== 0)
      throw new ExitError(
        `${what} failed (${args[0]} exit ${result.code})${result.stderr ? `: ${result.stderr.trim()}` : ""}`,
        1,
      );
    return result;
  }

  private installBinary(binary: Uint8Array): void {
    const tmp = this.sys.writeTemp(NAME, binary);

    try {
      this.privileged(["install", "-m", "755", tmp, `${BIN}.new`], "installing the binary");
      this.privileged(["mv", "-f", `${BIN}.new`, BIN], "installing the binary");
    } finally {
      this.sys.removeTemp(tmp);
    }
  }

  /** Writes the config and the unit. A file that exists is kept as `.bak`. */
  private writeFiles(config: string): void {
    this.privileged(["mkdir", "-p", CONFIG_DIR], "creating the configuration directory");

    for (const [file, text] of [
      [CONFIG, config],
      [UNIT_PATH, UNIT],
    ] as const) {
      if (this.sys.exists(file)) this.privileged(["cp", "-p", file, `${file}.bak`], `backing up ${file}`);
      this.privileged(["tee", file], `writing ${file}`, text);
    }
  }

  /** Installs the binary, the config and the unit, and the optional sshd drop-in and sudo approval files. */
  install(binary: Uint8Array, config: string, plan: SetupPlan, flags: Flags): void {
    this.installBinary(binary);
    this.writeFiles(config);
    this.out(`installed ${BIN}, ${CONFIG} and ${UNIT_PATH}`);
    const { serviceUser } = plan.nf;

    if (serviceUser && !this.sys.exists(`/home/${serviceUser}/.local/bin/claude`)) {
      this.out(
        `warning: /home/${serviceUser}/.local/bin/claude was not found. Instances run as ${serviceUser}, so claude must be installed for that user`,
      );
    }

    installSshdDropin(this.sys, flags, this.out);
    if (plan.elevateArgs) installElevate(this.sys, plan.elevateArgs, this.out);
  }

  /** Enables and starts the service. A service that ran before is restarted, to read the new files. */
  start(wasActive: boolean): void {
    this.privileged(["systemctl", "daemon-reload"], "systemctl daemon-reload");
    this.privileged(["systemctl", "enable", "--now", NAME], "starting the service");
    if (wasActive) this.privileged(["systemctl", "restart", NAME], "restarting the service");
  }

  /** The certificate of the node, or `undefined` while it is not there yet. */
  private readCertificate(): string | undefined {
    const result = this.sys.sudo(["cat", CERT]);
    return result.code === 0 && result.stdout.includes("BEGIN CERTIFICATE") ? result.stdout : undefined;
  }

  private async answersHealth(origin: string, pem: string): Promise<boolean> {
    try {
      const response = await this.sys.fetch(`${origin}/healthz`, {
        tls: { ca: pem },
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false; // not up yet
    }
  }

  /** Waits until the node answers over TLS with its own certificate, and returns that certificate. */
  async waitHealthy(origin: string): Promise<string> {
    const deadline = this.sys.now() + HEALTH_WAIT_MS;

    for (;;) {
      if (this.sys.now() >= deadline) {
        const log = this.sys.sudo(["journalctl", "-u", NAME, "-n", "15", "--no-pager"]).stdout.trim();
        throw new ExitError(
          `the node did not become healthy within ${HEALTH_WAIT_MS / 1000} seconds. Last log lines:\n${log}`,
          1,
        );
      }

      const pem = this.readCertificate();
      if (pem !== undefined && (await this.answersHealth(origin, pem))) return pem;
      await this.sys.sleep(500);
    }
  }
}

/** Registers the node with the hub. A failure says how to register by hand, because the node runs already. */
async function registerNode(
  hub: HubClient,
  host: { id: string; name: string | undefined; url: string; fingerprint: string },
): Promise<void> {
  try {
    await hub.request("POST", "/cli/api/hosts", {
      id: host.id,
      ...(host.name ? { name: host.name } : {}),
      url: host.url,
      fingerprint: host.fingerprint,
    });
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    throw new ExitError(
      `${error.message}. The node is installed and running at ${host.url}. After fixing the cause, register it with: claude-rc host add ${host.id} --url ${host.url} --fingerprint ${host.fingerprint}`,
      error.code,
    );
  }
}

/**
 * `claude-rc node setup`: installs this machine as a node and registers it with the hub. Nothing on the machine
 * changes until the checks, the hub's answer and the download have all succeeded.
 */
export async function nodeSetup(options: {
  flags: Flags;
  hubUrl: string;
  hub: HubClient;
  out: (line: string) => void;
  sys?: Sys;
  /** Asks one question of `--interactive`. */
  ask?: (question: string) => Promise<string>;
  /** Whether there is a terminal to ask on. The default is `process.stdin.isTTY`. */
  isTerminal?: () => boolean;
}): Promise<void> {
  const sys = options.sys ?? hostSys;
  const { out } = options;
  const flags = options.flags.interactive ? await askSudoValues(options) : options.flags;

  // 1. Checks
  const plan = planSetup(sys, flags);

  // 2. The hub's values
  const enrollment = requireHubKeys(await options.hub.request<unknown>("GET", "/cli/api/node-enrollment"));

  // 3. The server binary
  const binary = await obtainBinary(sys, flags, `${NAME}-linux-${plan.cpu}`, out);
  const config = renderNodeConfig({ hub: options.hubUrl, enrollment, ...plan.nf });

  // 4. Install, 5. Start and wait
  const installer = new NodeInstaller(sys, out);
  installer.install(binary, config, plan, flags);
  installer.start(plan.active);
  const pem = await installer.waitHealthy(plan.origin.origin);

  // 6. Register: the fingerprint comes from the node's own certificate file
  const fingerprint = `sha256:${sha256(new X509Certificate(pem).raw)}`;
  await registerNode(options.hub, { id: plan.id, name: flags.name, url: plan.url, fingerprint });

  // 7. Summary
  out(`registered host ${plan.id} at ${plan.url}`);
  out(`  fingerprint: ${fingerprint}`);
  out(`  config:      ${CONFIG}`);
  out(`To remove it: claude-rc host remove ${plan.id}   and on this machine: sudo systemctl disable --now ${NAME}`);
}

/** Prints the lines of a command output that are not blank. */
function printLines(text: string, out: (line: string) => void): void {
  for (const line of text.split("\n")) if (line.trim()) out(line);
}

/**
 * The sshd drop-in for the dedicated key file of managed targets. The installed launcher binary does the work as root,
 * never this CLI. A failure is a warning: the node works without it, and the owner can run the command later.
 */
function installSshdDropin(sys: Sys, flags: Flags, out: (line: string) => void): void {
  if (flags["no-sshd"]) {
    out("skipped the sshd drop-in (--no-sshd)");
    return;
  }

  const later = "Run later: sudo claude-rc node sshd install";

  if (!sys.hasCommand("timeout")) {
    out(`warning: the sshd drop-in was not installed: the timeout command was not found. ${later}`);
    return;
  }

  // An older launcher has no `sshd-dropin` command and starts the server instead, so the call has a time limit.
  // `timeout` runs as root next to the launcher, so it can kill it. A time limit on the sudo process could not.
  const result = sys.sudo(["timeout", "-k", "5", String(SSHD_DROPIN_TIMEOUT_S), BIN, "sshd-dropin", "install"]);
  // The launcher prints the result and the reload state.
  printLines(result.stdout, out);
  if (result.code === 0) return;

  if (result.code === 124 || result.code === 137) {
    out(
      `warning: the sshd drop-in step did not end within ${SSHD_DROPIN_TIMEOUT_S} s (an older claude-rc-launcher has no sshd-dropin command and starts the server instead). ${later}`,
    );
    return;
  }

  const detail = result.stderr.trim().replace(/\.$/, "") || `exit code ${result.code}`;
  out(`warning: the sshd drop-in was not installed: ${detail}. ${later}`);
}

const words = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);
const isYes = (answer: string): boolean => /^y(es)?$/i.test(answer);

type Ask = (question: string) => Promise<string>;

/** The question function of `--interactive`. It trims the answer. Without a terminal, the command stops. */
function requireTerminal(options: { ask?: (question: string) => Promise<string>; isTerminal?: () => boolean }): Ask {
  const { ask } = options;
  const hasTerminal = options.isTerminal ? options.isTerminal() : process.stdin.isTTY;
  if (!hasTerminal || !ask) throw new ExitError("--interactive needs a terminal", 1);
  return async (question) => (await ask(`${question} `)).trim();
}

/** The list that a flag gave, or the words of the answer to the question. */
async function listOrAsk(given: string[] | undefined, ask: Ask, question: string): Promise<string[]> {
  return given?.length ? given : words(await ask(question));
}

/** The key that signs the sudo tickets: a fingerprint or a key file. The flags win. An empty fingerprint asks for a file. */
async function askKey(
  flags: Flags,
  ask: Ask,
): Promise<{ fingerprint: string | undefined; keyFile: string | undefined }> {
  const fingerprint = flags["sudo-key-fingerprint"];
  const keyFile = flags["sudo-key-file"];
  if (fingerprint !== undefined || keyFile !== undefined) return { fingerprint, keyFile };
  const typed = await ask("Key fingerprint that the authentik setup printed (empty to give a key file):");
  if (typed !== "") return { fingerprint: typed, keyFile };
  return { fingerprint: undefined, keyFile: await ask("Path of the key file:") };
}

/** What the questions of `--interactive` gave. An empty text is left out. */
interface SudoAnswers {
  issuer: string;
  clientId: string;
  users: string[];
  approvers: string[];
  fingerprint: string | undefined;
  keyFile: string | undefined;
  fixSudoers: boolean;
}

/** The flags plus the answers, as if the user had typed them. */
function withSudoAnswers(flags: Flags, answers: SudoAnswers): Flags {
  return {
    ...flags,
    sudo: true,
    ...(answers.fixSudoers ? { "sudo-fix-sudoers": true } : {}),
    ...(answers.issuer ? { "sudo-issuer": answers.issuer } : {}),
    ...(answers.clientId ? { "sudo-client-id": answers.clientId } : {}),
    "sudo-user": answers.users,
    "sudo-approver": answers.approvers,
    ...(answers.fingerprint ? { "sudo-key-fingerprint": answers.fingerprint } : {}),
    ...(answers.keyFile ? { "sudo-key-file": answers.keyFile } : {}),
  };
}

/**
 * `--interactive`: asks whether to set up sudo approval on this node, and then for the values that the flags did not
 * give. It returns the flags with the answers. Without a terminal, it stops.
 */
async function askSudoValues(options: {
  flags: Flags;
  ask?: (question: string) => Promise<string>;
  isTerminal?: () => boolean;
}): Promise<Flags> {
  const { flags } = options;
  const ask = requireTerminal(options);
  if (!flags.sudo && !isYes(await ask("Set up sudo approval on this node? [y/N]"))) return flags;

  const issuer = flags["sudo-issuer"] ?? (await ask("Issuer address of the sudo application:"));
  const clientId = flags["sudo-client-id"] ?? (await ask("Client id of the sudo application:"));
  const users = await listOrAsk(
    flags["sudo-user"],
    ask,
    "Session users on this node that may use sudo (names separated by spaces):",
  );
  const approvers = await listOrAsk(
    flags["sudo-approver"],
    ask,
    "authentik users who can approve (names separated by spaces):",
  );
  const { fingerprint, keyFile } = await askKey(flags, ask);
  // Only root reads /etc/sudoers, so the question comes before the install finds out whether the line is missing.
  const fixSudoers =
    flags["sudo-fix-sudoers"] ??
    isYes(
      await ask(
        "If /etc/sudoers does not read /etc/sudoers.d, may the install add the include line? A backup is kept. [y/N]",
      ),
    );
  return withSudoAnswers(flags, { issuer, clientId, users, approvers, fingerprint, keyFile, fixSudoers });
}

/** One argument of a command that a person pastes into a shell: single quotes when it has a character that needs them. */
const shellWord = (word: string): string =>
  /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The time limit of the `elevate install` call. The real call downloads the helper, so it gets more time than the drop-in. */
const ELEVATE_TIMEOUT_S = 60;

const SUDO_VALUE_FLAGS = ["sudo-issuer", "sudo-client-id", "sudo-key-fingerprint", "sudo-key-file"] as const;
const SUDO_LIST_FLAGS = [
  "sudo-user",
  "sudo-approver",
  "sudo-device-key",
  "sudo-device-fingerprint",
  "sudo-device-name",
] as const;
/** The flags of the authentik signer. They mean nothing without `--sudo-issuer`. */
const SUDO_AUTHENTIK_FLAGS = ["sudo-client-id", "sudo-approver", "sudo-key-fingerprint", "sudo-key-file"] as const;

/** A `--sudo-*` flag without `--sudo` is a mistake: it would be ignored. */
function checkNoSudoFlags(flags: Flags): void {
  const stray = [...SUDO_VALUE_FLAGS, ...SUDO_LIST_FLAGS].find((name) => {
    const value = flags[name];
    return Array.isArray(value) ? value.length > 0 : value !== undefined;
  });
  if (stray) throw new ExitError(`--${stray} needs --sudo`, 1);
  if (flags["sudo-fix-sudoers"]) throw new ExitError("--sudo-fix-sudoers needs --sudo", 1);
}

/** The authentik signer of `--sudo`: all of its values, or none of them. */
interface SudoAuthentik {
  issuer: string;
  clientId: string;
  approvers: string[];
}

/** True when `--sudo-issuer` is missing, but a flag that needs it is given. */
const hasStrayAuthentikFlag = (flags: Flags): boolean =>
  SUDO_AUTHENTIK_FLAGS.some((name) => {
    const value = flags[name];
    return Array.isArray(value) ? value.length > 0 : value !== undefined;
  });

/**
 * The values that `--sudo` needs, in the order of the usage text. The authentik signer is the issuer, the client id and
 * the approvers; without it, a device signer is needed.
 */
function requireSudoValues(flags: Flags): { authentik?: SudoAuthentik; users: string[] } {
  const signer = requireIssuerAndClientId(flags);
  const users = flags["sudo-user"] ?? [];
  if (users.length === 0) throw new ExitError("--sudo needs --sudo-user: a user whose sessions may use sudo", 1);
  if (!signer) return { users };
  const approvers = flags["sudo-approver"] ?? [];
  if (approvers.length === 0) throw new ExitError("--sudo needs --sudo-approver: an authentik user who can approve", 1);
  return { authentik: { ...signer, approvers }, users };
}

/** The issuer and the client id, or `undefined` for a node with devices only (a device and no authentik flag). */
function requireIssuerAndClientId(flags: Flags): { issuer: string; clientId: string } | undefined {
  const { "sudo-issuer": issuer, "sudo-client-id": clientId } = flags;

  if (issuer === undefined) {
    if ((flags["sudo-device-key"]?.length ?? 0) > 0 && !hasStrayAuthentikFlag(flags)) return undefined;

    throw new ExitError(
      "--sudo needs --sudo-issuer: the issuer address of the sudo application (or --sudo-device-key: a device signer)",
      1,
    );
  }

  if (clientId === undefined)
    throw new ExitError("--sudo needs --sudo-client-id: the client id of the sudo application", 1);
  return { issuer, clientId };
}

/**
 * The arguments of the devices, in the order of the flags: the nth fingerprint and name belong to the nth key. The
 * install of a node has no terminal, so every key needs its fingerprint. A name is given for each key or for none.
 */
function deviceArgs(flags: Flags): string[] {
  const keys = flags["sudo-device-key"] ?? [];
  const fingerprints = flags["sudo-device-fingerprint"] ?? [];
  const names = flags["sudo-device-name"] ?? [];

  requireDeviceGroup("sudo-device-fingerprint", fingerprints.length, keys.length);
  requireDeviceGroup("sudo-device-name", names.length, keys.length);

  if (keys.length > 0 && fingerprints.length === 0) {
    throw new ExitError(
      "--sudo-device-key needs --sudo-device-fingerprint for each key: the full fingerprint of the device",
      1,
    );
  }

  return keys.flatMap((keyFile, index) => {
    const name = names.at(index);

    return [
      "--device-key",
      keyFile,
      "--device-fingerprint",
      fingerprints.at(index) ?? "",
      ...(name === undefined ? [] : ["--device-name", name]),
    ];
  });
}

/** A flag of the device group is given once for each key, or not at all. */
function requireDeviceGroup(flag: string, count: number, keyCount: number): void {
  if (count === 0) return;
  if (keyCount === 0) throw new ExitError(`--${flag} needs --sudo-device-key`, 1);

  if (count !== keyCount) {
    throw new ExitError(`--${flag} must be given once for each --sudo-device-key (${keyCount}), not ${count} times`, 1);
  }
}

/** Exactly one of the fingerprint and the key file must be given. */
function checkKeyChoice(flags: Flags): void {
  const fingerprint = flags["sudo-key-fingerprint"];
  const keyFile = flags["sudo-key-file"];
  if (fingerprint === undefined && keyFile === undefined)
    throw new ExitError("--sudo needs --sudo-key-fingerprint or --sudo-key-file", 1);
  if (fingerprint !== undefined && keyFile !== undefined)
    throw new ExitError("use --sudo-key-fingerprint or --sudo-key-file, not both", 1);
}

/**
 * The arguments of `elevate install` for `--sudo`, or `undefined` without `--sudo`. It checks the flags before the
 * install changes anything: a `--sudo-*` flag without `--sudo`, and a missing value, stop the command.
 */
export function sudoElevateArgs(flags: Flags): string[] | undefined {
  if (!flags.sudo) {
    checkNoSudoFlags(flags);
    return undefined;
  }

  const devices = deviceArgs(flags);
  const { authentik, users } = requireSudoValues(flags);
  if (authentik) checkKeyChoice(flags);

  return [
    "elevate",
    "install",
    ...(authentik ? ["--issuer", authentik.issuer, "--client-id", authentik.clientId] : []),
    ...users.flatMap((user) => ["--user", user]),
    ...(authentik ? authentikArgs(flags, authentik) : []),
    ...devices,
    ...(flags["sudo-fix-sudoers"] ? ["--fix-sudoers"] : []),
  ];
}

/** The approvers and the key of the authentik signer. */
function authentikArgs(flags: Flags, authentik: SudoAuthentik): string[] {
  const fingerprint = flags["sudo-key-fingerprint"];

  return [
    ...authentik.approvers.flatMap((approver) => ["--approver", approver]),
    ...(fingerprint === undefined ? ["--key-file", flags["sudo-key-file"] ?? ""] : ["--key-fingerprint", fingerprint]),
  ];
}

/**
 * The sudo node files, with `claude-rc-launcher elevate install`. The installed launcher binary does the work as root.
 * A failure is a warning: the node works without sudo approval, and the owner can run the command later.
 */
function installElevate(sys: Sys, elevateArgs: string[], out: (line: string) => void): void {
  const later = `Run later: sudo ${[BIN, ...elevateArgs].map(shellWord).join(" ")}`;

  if (!sys.hasCommand("timeout")) {
    out(`warning: sudo approval was not set up: the timeout command was not found. ${later}`);
    return;
  }

  // An older launcher has no `elevate` command and starts the server instead, so the call has a time limit.
  const result = sys.sudo(["timeout", "-k", "5", String(ELEVATE_TIMEOUT_S), BIN, ...elevateArgs]);
  printLines(result.stdout, out);
  if (result.code === 0) return;

  if (result.code === 124 || result.code === 137) {
    out(
      `warning: sudo approval was not set up: the step did not end within ${ELEVATE_TIMEOUT_S} s (an older claude-rc-launcher has no elevate command and starts the server instead). ${later}`,
    );
    return;
  }

  const detail = result.stderr.trim().replace(/\.$/, "") || `exit code ${result.code}`;
  out(`warning: sudo approval was not set up: ${detail}. ${later}`);
}

/** `node update` needs Linux with systemd. */
function checkSystemdHost(sys: Sys): void {
  if (sys.platform !== "linux")
    throw new ExitError(`node update works on Linux with systemd only (this is ${sys.platform})`, 1);
  if (!sys.hasCommand("systemctl"))
    throw new ExitError("systemctl was not found. The node runs as a systemd service", 1);
}

/** The checks of `node update`: Linux with systemd, a build for this CPU, and a machine that is a node already. */
function checkNodeUpdate(sys: Sys, flags: Flags): "x64" | "arm64" | undefined {
  checkSystemdHost(sys);
  if (flags.binary && flags.release)
    throw new ExitError(
      "--binary and --release cannot be used together: --binary installs a file, --release downloads one",
      1,
    );
  const cpu = releaseCpu(sys);
  if (!cpu && !flags.binary)
    throw new ExitError(`unsupported CPU architecture: ${sys.arch}. Use --binary with a build for this machine`, 1);
  if (!sys.exists(BIN) || !sys.exists(UNIT_PATH))
    throw new ExitError(
      `this machine is not set up as a node (${BIN} or ${UNIT_PATH} is missing). Run "claude-rc node setup" first`,
      1,
    );
  return cpu;
}

/** Puts the new binary in place. The old one is kept as `.prev`. */
function installNodeBinary(sys: Sys, binary: Uint8Array): void {
  try {
    installWithBackup(sudoIo(sys), BIN, binary);
  } catch (error) {
    if (error instanceof ReleaseError) throw new ExitError(error.message, 1);
    throw error;
  }
}

/** Puts the previous binary back after a failed update and says what happened. It always throws. */
function rollBackNodeUpdate(sys: Sys, out: (line: string) => void): never {
  const log = () => {
    const text = sys.sudo(["journalctl", "-u", NAME, "-n", "15", "--no-pager"]).stdout.trim();
    if (text) out(text);
  };

  if (!restorePrevious(sudoIo(sys), BIN)) {
    log();
    throw new ExitError(
      `the update failed and the previous binary could not be restored. The NEW binary is still installed and ${NAME} may be down or crash-looping. The previous binary is at ${BIN}.prev. To restore it by hand, run: sudo mv -f ${BIN}.prev ${BIN} && sudo systemctl restart ${NAME}`,
      1,
    );
  }

  const restarted = sys.sudo(["systemctl", "restart", NAME]).code === 0;
  log();
  throw new ExitError(
    restarted
      ? `the update failed: ${NAME} did not become active and stay active within ${HEALTH_WAIT_MS / 1000} seconds. The previous binary was restored and the service was restarted`
      : `the update failed: ${NAME} did not become active and stay active within ${HEALTH_WAIT_MS / 1000} seconds. The previous binary is back in place at ${BIN}, but the service did not restart. Last log lines are above`,
    1,
  );
}

/**
 * `claude-rc node update`: replaces the server binary of an installed node and restarts the service. The previous
 * binary is kept as `.prev` and comes back if the service does not stay active. The config, the unit, the
 * certificate and the registration are not touched, and the hub is not called.
 */
export async function nodeUpdate(options: { flags: Flags; out: (line: string) => void; sys?: Sys }): Promise<void> {
  const sys = options.sys ?? hostSys;
  const { flags, out } = options;
  const cpu = checkNodeUpdate(sys, flags);
  const binary = await obtainBinary(sys, flags, `${NAME}-linux-${cpu}`, out);

  if (sha256(binary) === sha256(sys.readFile(BIN))) {
    out("already up to date");
    return;
  }

  installNodeBinary(sys, binary);
  // Restart and wait for the service to stay active.
  const healthy = sys.sudo(["systemctl", "restart", NAME]).code === 0 && (await waitForActive(sys));

  if (healthy) {
    out(`updated ${BIN} (the previous binary is kept as ${BIN}.prev) and restarted ${NAME}`);
    return;
  }

  rollBackNodeUpdate(sys, out);
}
