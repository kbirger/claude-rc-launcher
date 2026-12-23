import { jwkFingerprint } from "../../authentik";
import type { Jwk } from "../../authentik";
import { VERSION } from "../../shared/version";
import { downloadAsset, RELEASE_TAG_RE, sha256 } from "../../updates";
import { publicKeyOf } from "../devicekey";
import { authentikDropWarning, mergeDeviceState, pinDevices, requireDeviceValues } from "./deviceSigners";
import type { DeviceInstallInput, DeviceState, PinnedDevice, RemovedDevice } from "./deviceSigners";
import { approveSudoers, ElevatePreflight, readsSudoersDir, SUDOERS_PATH, visudoDetail } from "./ElevatePreflight";
import { ElevateError } from "./errors";

// The node files of sudo approval: the helper binary, /etc/claude-rc/elevate.json, the state folder of the helper and
// the sudoers file. A mistake here can give root to the wrong user or break sudo on the host, so every name that goes
// into a file is checked first, the sudoers file is checked with `visudo -cf` before it moves into place, and the
// sudoers file is the last file that moves. All machine access goes through `ElevateMachine`, so the tests use a fake.

export const ELEVATE_HELPER_PATH = "/usr/local/libexec/claude-rc-elevate";
export const ELEVATE_CONFIG_PATH = "/etc/claude-rc/elevate.json";
export const ELEVATE_STATE_DIR = "/var/lib/claude-rc-elevate";
export const ELEVATE_SUDOERS_PATH = "/etc/sudoers.d/claude-rc-elevate";
/** The fixed PATH of the helper. The helper resolves the command with it and gives it to the command. */
export const ELEVATE_FIXED_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const HELPER_MODE = 0o755;
const CONFIG_MODE = 0o644;
const STATE_MODE = 0o700;
const SUDOERS_MODE = 0o440;
const MARKER = "# Managed by claude-rc-launcher. Remove it with: sudo claude-rc-launcher elevate remove";
const COMMAND = "claude-rc-launcher elevate";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY = 1 << 20;

/** The name of a Linux account that sudoers can read as a plain user name. A trailing `$` is allowed (machine accounts). */
const USER_RE = /^[a-z_][a-z0-9_-]*[$]?$/;
const MAX_USER = 32;
/** An authentik username. It may hold an e-mail address, but never a comma, a quote, a space or a control character. */
const APPROVER_RE = /^[\w.@+-]+$/;
const MAX_APPROVER = 150;
const WORD_RE = /^[\w.-]+$/;
const KID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export interface ElevateStat {
  kind: "file" | "dir" | "link" | "other";
  mode: number;
  uid: number;
}

/** A file read without following a link. The stat is the one of the open file, so it cannot change after the check. */
export type ElevateRead = { kind: "missing" } | { kind: "link" } | { kind: "ok"; data: Uint8Array; stat: ElevateStat };

export interface VisudoResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The machine of the node files. Each method is one call to the machine. */
export interface ElevateMachine {
  isRoot(): boolean;
  hostname(): string;
  /** `process.arch`, for example `x64` or `arm64`. */
  arch(): string;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** A file of the local disk. `undefined` when the file does not exist. */
  readFile(path: string): Promise<Uint8Array | undefined>;
  /** Opens the file with O_NOFOLLOW and reads it. The stat comes from the open file. */
  readNoFollow(path: string): Promise<ElevateRead>;
  /**
   * Writes a new temporary file in the folder of `path`, makes the folder when it is missing, sets the mode and gives
   * the file to root. Gives the path of the temporary file. The name holds a dot after the name of `path`, so sudo
   * ignores a temporary file in /etc/sudoers.d.
   */
  writeTemp(path: string, data: Uint8Array | string, mode: number): Promise<string>;
  /** Makes the folder when it is missing, and sets its mode and owner root. */
  ensureDir(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes the file. No error when it is missing. */
  removeFile(path: string): Promise<void>;
  /** Does not follow a link. `undefined` when the path does not exist. */
  stat(path: string): Promise<ElevateStat | undefined>;
  /** `visudo -cf <file>`, or `visudo -c` without a file. */
  visudo(file?: string): Promise<VisudoResult>;
  /** True when visudo is installed. */
  hasVisudo(): boolean;
  /** The output of `sudo -V`. `undefined` when sudo is not installed. */
  sudoVersion(): Promise<string | undefined>;
  /** True when the path is a socket. It follows a link, as /dev/log is often a link to the journal socket. */
  isSocket(path: string): Promise<boolean>;
  /** True when root can write the folder, or the nearest folder above it that exists. A read-only mount gives false. */
  writable(path: string): Promise<boolean>;
  /** The names in a folder. `undefined` when the folder does not exist. */
  listDir(path: string): Promise<string[] | undefined>;
}

export { ElevateError };

export interface ElevateInstallOptions {
  /** The authentik signer: `issuer`, `clientId` and `approvers` come together, or none of them does. */
  issuer?: string;
  clientId?: string;
  /** The session users. Each gets one line in the sudoers file. */
  users: string[];
  /** The authentik usernames that can approve. */
  approvers?: string[];
  /** The device signers to pin. At least one signer (authentik or a device) is needed. */
  devices?: DeviceInstallInput[];
  /** Default: the hostname. */
  nodeName?: string;
  /** The users that a command can run as. Default: `root`. */
  runAs?: string[];
  /**
   * The account of a node service that does not run as root. It gets one more line, for `devices list` and
   * `devices apply` only, so that the node can list the signers and apply a signed change.
   */
  serviceUser?: string;
  keyFingerprint?: string;
  keyFile?: string;
  helperFile?: string;
  interactive?: boolean;
  /** Adds the include line of /etc/sudoers.d to /etc/sudoers without asking, when it is missing. */
  fixSudoers?: boolean;
}

export interface ElevateUi {
  out(line: string): void;
  /** The question of `--interactive`. */
  ask?(question: string): Promise<string>;
}

export interface InstalledFile {
  path: string;
  mode: number;
}

export interface FileStatus {
  path: string;
  expected: number;
  state: "missing" | { mode: number; owner: string; wrongType?: string };
}

export interface RemoveResult {
  removed: string[];
  /** Paths that `remove` leaves in place on purpose, and that exist. */
  kept: string[];
}

export interface ElevateStatus {
  files: FileStatus[];
  node?: string;
  keyIds?: string[];
  /** The ids of the enrolled devices in elevate.json. */
  deviceIds?: string[];
  /** Why elevate.json could not be read, when it exists. */
  configError?: string;
  visudo: "ok" | "failed" | "skipped";
  /** Whether /etc/sudoers reads /etc/sudoers.d. "skipped" without root, because only root can read /etc/sudoers. */
  sudoersDir: "yes" | "no" | "skipped";
  /**
   * True when each file has its mode and owner root, elevate.json is readable, /etc/sudoers reads /etc/sudoers.d and
   * `visudo -c` does not fail.
   */
  ok: boolean;
}

export interface ElevateInstallerOptions {
  /** The version of the launcher. Default: the version of this build. */
  version?: string;
  /** The clock, in milliseconds. It dates the devices that the install pins. Default: `Date.now`. */
  now?: () => number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The kid of each entry of a list in elevate.json. A value that is no list gives none. */
const kidsOf = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((item) => (isRecord(item) ? String(item.kid) : "?")) : [];

/** elevate.json is readable with a node name and a key list, a device list, or both. */
const isReadableConfig = (parsed: unknown): parsed is Record<string, unknown> & { node: string } =>
  isRecord(parsed) && typeof parsed.node === "string" && (Array.isArray(parsed.keys) || Array.isArray(parsed.devices));

const unique = (items: string[]): string[] => [...new Set(items)];

/** The parsed address, or `undefined` when the text is not one. */
function parseUrl(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

/** True for an https address with no user name and no password. */
function isHttpsWithoutLogin(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password;
}

/** The jwks address of the discovery document. It must be an https address on the host of the issuer, with no login. */
function requireIssuerJwksUrl(uri: unknown, issuer: string, discoveryUrl: string): URL {
  const issuerHost = new URL(issuer).host;
  const jwksUrl = typeof uri === "string" ? parseUrl(uri) : undefined;

  if (!jwksUrl || !isHttpsWithoutLogin(jwksUrl) || jwksUrl.host !== issuerHost) {
    throw new ElevateError(`the jwks_uri of ${discoveryUrl} is not an https address on ${issuerHost}`);
  }

  return jwksUrl;
}

/** The files that `status` checks: path, mode and type. */
const EXPECTED_FILES: [string, number, "file" | "dir"][] = [
  [ELEVATE_HELPER_PATH, HELPER_MODE, "file"],
  [ELEVATE_CONFIG_PATH, CONFIG_MODE, "file"],
  [ELEVATE_STATE_DIR, STATE_MODE, "dir"],
  [ELEVATE_SUDOERS_PATH, SUDOERS_MODE, "file"],
];

/** The authentik signer: all three values, or none. */
interface AuthentikSigner {
  issuer: string;
  clientId: string;
  approvers: string[];
}

interface CheckedElevateOptions {
  authentik?: AuthentikSigner;
  devices: DeviceInstallInput[];
  node: string;
  users: string[];
  runAs: string[];
  serviceUser?: string;
}

function requireSomeEntries(users: string[], runAs: string[]): void {
  if (users.length === 0) throw new ElevateError("at least one session user is needed");
  if (runAs.length === 0) throw new ElevateError("at least one run-as user is needed");
}

/** True when any value of the authentik signer is given. */
const authentikGiven = (options: ElevateInstallOptions): boolean =>
  options.issuer !== undefined || options.clientId !== undefined || (options.approvers?.length ?? 0) > 0;

/** Without authentik values, the install needs a device, and no authentik key option may be left over. */
function requireDeviceSigner(options: ElevateInstallOptions): void {
  if (options.keyFile !== undefined || options.keyFingerprint !== undefined) {
    throw new ElevateError("a key file or key fingerprint needs the authentik issuer (--issuer)");
  }

  if (!options.devices?.length) {
    throw new ElevateError("at least one signer is needed: the authentik values (--issuer) or a device (--device-key)");
  }
}

/**
 * The authentik signer of the options, or `undefined` when none of its values is given. The values come together:
 * a part of them is an error. Without authentik, a device is the signer, so one of the two is needed.
 */
function authentikOf(options: ElevateInstallOptions): AuthentikSigner | undefined {
  if (!authentikGiven(options)) {
    requireDeviceSigner(options);
    return undefined;
  }

  const approvers = unique(options.approvers ?? []);
  const { issuer, clientId } = options;
  if (issuer === undefined) throw new ElevateError("the authentik values need an issuer (--issuer)");
  if (clientId === undefined) throw new ElevateError("the authentik values need a client id (--client-id)");
  if (approvers.length === 0) throw new ElevateError("at least one approver is needed");
  return { issuer: requireIssuer(issuer), clientId, approvers };
}

/** The session users, the run-as users and the service user, checked. */
function checkedAccounts(
  options: ElevateInstallOptions,
): Pick<CheckedElevateOptions, "users" | "runAs" | "serviceUser"> {
  const users = unique(options.users);
  const runAs = unique(options.runAs ?? ["root"]);
  requireSomeEntries(users, runAs);
  for (const name of users) requireAccount(name, "session user");
  for (const name of runAs) requireAccount(name, "run-as user");
  const { serviceUser } = options;
  if (serviceUser === undefined) return { users, runAs };
  requireAccount(serviceUser, "service user");
  return { users, runAs, serviceUser };
}

function requireApprovers(approvers: string[]): void {
  for (const name of approvers) {
    if (name.length > MAX_APPROVER || !APPROVER_RE.test(name)) {
      throw new ElevateError(
        `the approver ${JSON.stringify(name)} is not valid: use letters, digits and . _ @ + - only, up to ${MAX_APPROVER} characters`,
      );
    }
  }
}

/** A name that goes into a file: letters, digits and . _ - only, up to `max` characters. */
function requireWord(value: string, label: string, max: number): void {
  if (value.length > max || !WORD_RE.test(value)) {
    throw new ElevateError(
      `the ${label} ${JSON.stringify(value)} is not valid: use letters, digits and . _ - only, up to ${max} characters`,
    );
  }
}

/** The values of authentik that go into elevate.json. */
function requireAuthentik(authentik: AuthentikSigner): void {
  requireApprovers(authentik.approvers);
  requireWord(authentik.clientId, "client id", 128);
}

/** The key of the issuer counts only with the fingerprint of the option or a yes of the person. */
async function confirmKey(fingerprint: string, options: ElevateInstallOptions, ui: ElevateUi): Promise<void> {
  if (options.keyFingerprint !== undefined) {
    const given = options.keyFingerprint.trim().toLowerCase();

    if (given !== fingerprint) {
      throw new ElevateError(`the key fingerprint ${fingerprint} does not match ${given}. Nothing was changed.`);
    }

    return;
  }

  if (!options.interactive || !ui.ask) {
    throw new ElevateError("confirm the key: pass --key-fingerprint or --interactive");
  }

  const answer = (await ui.ask("Is this the fingerprint that the authentik setup printed? [y/N] ")).trim();
  if (answer.toLowerCase() !== "y") throw new ElevateError("the key was not confirmed. Nothing was changed.");
}

/** Writes, removes and checks the node files. */
export class ElevateInstaller {
  private readonly version: string;
  private readonly now: () => number;

  constructor(
    private readonly machine: ElevateMachine,
    options: ElevateInstallerOptions = {},
  ) {
    this.version = options.version ?? VERSION;
    this.now = options.now ?? Date.now;
  }

  /** The key of the issuer, fetched and confirmed. `undefined` when authentik is not a signer. */
  private async confirmedAuthentikKey(
    checked: CheckedElevateOptions,
    options: ElevateInstallOptions,
    ui: ElevateUi,
  ): Promise<Jwk | undefined> {
    if (!checked.authentik) return undefined;
    const key = await this.getKey(checked.authentik.issuer, options.keyFile);
    const fingerprint = jwkFingerprint(key);
    ui.out(`sudo key fingerprint: ${fingerprint}`);
    await confirmKey(fingerprint, options, ui);
    return key;
  }

  /** The devices of the install, read and confirmed one by one. A failure stops before any write. */
  private async confirmedDevices(
    checked: CheckedElevateOptions,
    options: ElevateInstallOptions,
    ui: ElevateUi,
  ): Promise<DeviceState> {
    const nowSeconds = Math.floor(this.now() / 1000);

    const pinned = await pinDevices(checked.devices, {
      readFile: (path) => this.machine.readFile(path),
      authentikApprovers: checked.authentik?.approvers ?? [],
      interactive: options.interactive,
      nowSeconds,
      ui,
    });

    const existing = await this.machine.readFile(ELEVATE_CONFIG_PATH);
    const dropped = authentikDropWarning(existing, checked.authentik !== undefined);
    if (dropped) ui.out(dropped);
    return mergeDeviceState(existing, pinned, {
      path: ELEVATE_CONFIG_PATH,
      nowSeconds,
      out: (line) => {
        ui.out(line);
      },
    });
  }

  /**
   * Installs the four files. The order: check every value, check the machine, decide about the include line of
   * /etc/sudoers.d, get the helper and the key, confirm the key, add the include line when it was allowed, stage the
   * sudoers file and let `visudo -cf` check it, stage the other files, then move the helper, the configuration and
   * last the sudoers file into place. Until the last move, nobody has a sudo right, and a failure leaves no
   * temporary file.
   */
  async install(options: ElevateInstallOptions, ui: ElevateUi): Promise<InstalledFile[]> {
    this.requireRoot(`install`);
    const checked = this.checkOptions(options);
    const preflight = new ElevatePreflight(this.machine);
    const version = await preflight.checkSystem(checked);
    const plan = await preflight.planSudoers(version);
    await approveSudoers(plan, options, ui);
    const helper = await this.getHelper(options.helperFile);
    ui.out(`helper sha256: ${sha256(helper)}`);
    const key = await this.confirmedAuthentikKey(checked, options, ui);
    const state = await this.confirmedDevices(checked, options, ui);

    const backup = await preflight.addInclude(plan);
    if (backup) ui.out(`added "${plan.line}" to /etc/sudoers (the old file is kept as ${backup})`);
    const config = elevateConfigText({ ...checked, ...(key ? { key } : {}), ...state });
    return this.write(helper, config, sudoersText(checked.users, checked.serviceUser));
  }

  /**
   * Removes the sudoers file, the configuration and the helper, in this order, so no grant is left when a later step
   * fails. The state folder stays: it holds no secret, and it keeps the list of used numbers, so a remove and a new
   * install within the life of a ticket cannot replay a used ticket.
   */
  async remove(): Promise<RemoveResult> {
    this.requireRoot("remove");
    const removed: string[] = [];

    for (const path of [ELEVATE_SUDOERS_PATH, ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH]) {
      if ((await this.machine.stat(path)) === undefined) continue;
      await this.machine.removeFile(path);
      removed.push(path);
    }

    const kept = (await this.machine.stat(ELEVATE_STATE_DIR)) === undefined ? [] : [ELEVATE_STATE_DIR];
    return { removed, kept };
  }

  /** Reads the files. It changes nothing. `visudo -c` needs root, so another user skips it. */
  async status(): Promise<ElevateStatus> {
    const files: FileStatus[] = [];
    let ok = true;

    for (const [path, mode, kind] of EXPECTED_FILES) {
      const checked = await this.checkFile(path, mode, kind);
      files.push(checked.file);
      ok = ok && checked.ok;
    }

    const status: ElevateStatus = { files, visudo: "skipped", sudoersDir: "skipped", ok };
    await this.readConfig(status);
    if (this.machine.isRoot()) await this.checkSudoers(status);
    return status;
  }

  /** The mode, owner and type of one file. `ok` is true when all three are as expected. */
  private async checkFile(
    path: string,
    mode: number,
    kind: "file" | "dir",
  ): Promise<{ file: FileStatus; ok: boolean }> {
    const stat = await this.machine.stat(path);
    if (!stat) return { file: { path, expected: mode, state: "missing" }, ok: false };

    const actual = stat.mode & 0o777;
    const owner = stat.uid === 0 ? "root" : `uid ${stat.uid}`;
    const wrongType = stat.kind === kind ? undefined : wrongTypeText(stat.kind, kind);
    const state = { mode: actual, owner, ...(wrongType ? { wrongType } : {}) };
    return { file: { path, expected: mode, state }, ok: actual === mode && stat.uid === 0 && stat.kind === kind };
  }

  /** Runs `visudo -c` and checks that /etc/sudoers reads /etc/sudoers.d. Only root can do both. */
  private async checkSudoers(status: ElevateStatus): Promise<void> {
    const result = await this.machine.visudo();
    status.visudo = result.code === 0 ? "ok" : "failed";
    if (result.code !== 0) status.ok = false;
    const sudoers = await this.machine.readFile(SUDOERS_PATH);
    status.sudoersDir = sudoers && readsSudoersDir(new TextDecoder().decode(sudoers)) ? "yes" : "no";
    if (status.sudoersDir === "no") status.ok = false;
  }

  private async readConfig(status: ElevateStatus): Promise<void> {
    const data = await this.machine.readFile(ELEVATE_CONFIG_PATH);
    if (data === undefined) return;

    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(data));

      if (!isReadableConfig(parsed)) {
        throw new Error("it has no node name, and no key list or device list");
      }

      status.node = parsed.node;
      status.keyIds = kidsOf(parsed.keys);
      status.deviceIds = kidsOf(parsed.devices);
    } catch (error) {
      status.configError = `${ELEVATE_CONFIG_PATH} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
      status.ok = false;
    }
  }

  private requireRoot(word: string): void {
    if (!this.machine.isRoot()) {
      throw new ElevateError(`${word} of the sudo node files needs root. Run: sudo ${COMMAND} ${word}`);
    }
  }

  /** Checks every value that goes into a file. Nothing is read or written before this passes. */
  private checkOptions(options: ElevateInstallOptions): CheckedElevateOptions {
    const accounts = checkedAccounts(options);
    const authentik = authentikOf(options);
    if (authentik) requireAuthentik(authentik);
    const devices = options.devices ?? [];
    requireDeviceValues(devices);

    const node = options.nodeName ?? this.machine.hostname();
    requireWord(node, "node name", 64);

    return { ...(authentik ? { authentik } : {}), devices, node, ...accounts };
  }

  /**
   * The helper runs as root, so a file that a user can change must never be the source. The file must be a regular
   * file (not a link), owned by root, and not writable by group or others. The file is not checked against a release.
   */
  private async getHelper(file: string | undefined): Promise<Uint8Array> {
    if (file !== undefined) return this.readHelperFile(file);
    return this.downloadHelper();
  }

  private async readHelperFile(file: string): Promise<Uint8Array> {
    const read = await this.machine.readNoFollow(file);
    const hint = `Copy it with: sudo install -o root -m 755 ${file} <dir>, and pass the copy.`;
    if (read.kind === "missing") throw new ElevateError(`cannot read the helper file ${file}`);
    if (read.kind === "link")
      throw new ElevateError(`the helper file ${file} is a link, and a link is refused. ${hint}`);

    if (read.stat.kind !== "file") {
      throw new ElevateError(`the helper file ${file} is not a regular file. ${hint}`);
    }

    if (read.stat.uid !== 0 || (read.stat.mode & 0o022) !== 0) {
      throw new ElevateError(
        `the helper file ${file} must be owned by root and not writable by group or others, because it runs as root. ${hint}`,
      );
    }

    if (read.data.length === 0) throw new ElevateError(`the helper file ${file} is empty`);
    return read.data;
  }

  private async downloadHelper(): Promise<Uint8Array> {
    const tag = `v${this.version}`;

    if (this.version === "dev" || !RELEASE_TAG_RE.test(tag)) {
      throw new ElevateError(
        `this is a dev build (version ${this.version}) and has no release helper: pass --helper <file>`,
      );
    }

    // The release names the helper assets like the other assets: `x64` and `arm64`, as in `process.arch`.
    const cpu = this.machine.arch();
    if (cpu !== "x64" && cpu !== "arm64") throw new ElevateError(`unsupported CPU architecture: ${cpu}`);

    try {
      const io = { fetch: ((url: string, init?: RequestInit) => this.machine.fetch(url, init)) as typeof fetch };
      return await downloadAsset(io, `claude-rc-elevate-linux-${cpu}`, tag);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ElevateError(`${detail}. Or pass --helper <file>`);
    }
  }

  /** The one signing key: from a file, or from the issuer over https. */
  private async getKey(issuer: string, file: string | undefined): Promise<Jwk> {
    if (file !== undefined) return this.readKeyFile(file);
    return this.fetchIssuerKey(issuer);
  }

  private async readKeyFile(file: string): Promise<Jwk> {
    const data = await this.machine.readFile(file);
    if (data === undefined) throw new ElevateError(`cannot read the key file ${file}`);
    let parsed: unknown;

    try {
      parsed = JSON.parse(new TextDecoder().decode(data));
    } catch (error) {
      throw new ElevateError(`the key file ${file} is not JSON: ${(error as Error).message}`);
    }

    return pickKey(isRecord(parsed) && Array.isArray(parsed.keys) ? parsed.keys : [parsed]);
  }

  /** Reads the discovery document of the issuer, then the key set that it points to. */
  private async fetchIssuerKey(issuer: string): Promise<Jwk> {
    const discoveryUrl = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const discovery = await this.getJson(discoveryUrl);
    const claimed = isRecord(discovery) ? discovery.issuer : undefined;

    // The helper compares `iss` of a ticket with this issuer as text, so a trailing slash must be the same.
    if (claimed !== issuer) {
      throw new ElevateError(
        `the issuer of ${discoveryUrl} is ${JSON.stringify(claimed)}, but --issuer is ${JSON.stringify(issuer)}. Pass the issuer exactly as the discovery document gives it`,
      );
    }

    const jwksUrl = requireIssuerJwksUrl(isRecord(discovery) ? discovery.jwks_uri : undefined, issuer, discoveryUrl);
    const jwks = await this.getJson(jwksUrl.href);
    return pickKey(isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : []);
  }

  /** A GET over https. A redirect is an error, so the request cannot leave the address that was checked. */
  private async getJson(url: string): Promise<unknown> {
    try {
      const response = await this.machine.fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.text();
      if (body.length > MAX_BODY) throw new Error("the answer is too large");
      return JSON.parse(body);
    } catch (error) {
      throw new ElevateError(`cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The sudoers file is staged and checked before the other files are staged. It moves last. */
  private async write(helper: Uint8Array, config: string, sudoers: string): Promise<InstalledFile[]> {
    const staged = new Set<string>();

    const stage = async (path: string, data: Uint8Array | string, mode: number): Promise<string> => {
      const temp = await this.machine.writeTemp(path, data, mode);
      staged.add(temp);
      return temp;
    };

    const move = async (temp: string, path: string): Promise<void> => {
      await this.machine.rename(temp, path);
      staged.delete(temp);
    };

    try {
      const sudoersTemp = await stage(ELEVATE_SUDOERS_PATH, sudoers, SUDOERS_MODE);
      const check = await this.machine.visudo(sudoersTemp);

      if (check.code !== 0) {
        throw new ElevateError(`visudo refused the sudoers file, so nothing was installed: ${visudoDetail(check)}`);
      }

      const helperTemp = await stage(ELEVATE_HELPER_PATH, helper, HELPER_MODE);
      const configTemp = await stage(ELEVATE_CONFIG_PATH, config, CONFIG_MODE);
      await this.machine.ensureDir(ELEVATE_STATE_DIR, STATE_MODE);
      await move(helperTemp, ELEVATE_HELPER_PATH);
      await move(configTemp, ELEVATE_CONFIG_PATH);
      await move(sudoersTemp, ELEVATE_SUDOERS_PATH);
    } catch (error) {
      for (const temp of staged) await this.machine.removeFile(temp).catch(() => undefined);
      if (error instanceof ElevateError) throw error;
      // The sudoers file moves last, so a failure before that gives no sudo right. A rerun repairs the other files.
      const detail = error instanceof Error ? error.message : String(error);
      throw new ElevateError(`the install failed and the sudoers file was not changed: ${detail}`);
    }

    return [
      { path: ELEVATE_HELPER_PATH, mode: HELPER_MODE },
      { path: ELEVATE_CONFIG_PATH, mode: CONFIG_MODE },
      { path: ELEVATE_STATE_DIR, mode: STATE_MODE },
      { path: ELEVATE_SUDOERS_PATH, mode: SUDOERS_MODE },
    ];
  }
}

/** The values of the node configuration. The installer checks them before it calls `elevateConfigText`. */
export interface ElevateConfigValues {
  node: string;
  /** The authentik signer: `authentik`, `key` and `devices` give at least one signer. */
  authentik?: AuthentikSigner;
  key?: Jwk;
  devices?: PinnedDevice[];
  /** The removed devices that the file remembers. */
  removed?: RemovedDevice[];
  runAs: string[];
}

/** The authentik part of the file: issuer, client id, key and approvers. Empty without authentik. */
function authentikConfig(values: ElevateConfigValues): Record<string, unknown> {
  const { authentik, key } = values;
  if (!authentik || !key) return {};

  return {
    issuer: authentik.issuer,
    clientId: authentik.clientId,
    // eslint-disable-next-line id-length -- x and y are the member names of an EC JWK
    keys: [{ kid: key.kid, kty: key.kty, crv: key.crv, x: key.x, y: key.y }],
    approvers: authentik.approvers,
  };
}

/** The devices of the file. Empty without a device. The members of a key are in the order crv, kty, x, y. */
function devicesConfig(values: ElevateConfigValues): Record<string, unknown> {
  const { devices, removed } = values;

  return {
    ...(devices?.length ? { devices: devices.map((device) => ({ ...device, key: publicKeyOf(device.key) })) } : {}),
    ...(removed?.length ? { removed } : {}),
  };
}

/** The text of /etc/claude-rc/elevate.json. Its keys are the ones of the Go `Config` in elevate/internal/config/config.go. */
export function elevateConfigText(values: ElevateConfigValues): string {
  const config = {
    node: values.node,
    ...authentikConfig(values),
    ...devicesConfig(values),
    runAs: values.runAs,
    path: ELEVATE_FIXED_PATH,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * One line for each session user. The helper checks the ticket, so the line allows only the `run` mode. A node service
 * that is not root gets one more line, for `devices list` and `devices apply`: `apply` checks the signature of a signer
 * itself, and `devices remove` stays a step that root takes by hand.
 */
export function sudoersText(users: string[], serviceUser?: string): string {
  const lines = users.map((name) => `${name} ALL=(root) NOPASSWD: ${ELEVATE_HELPER_PATH} run *`);

  if (serviceUser !== undefined) {
    lines.push(
      `${serviceUser} ALL=(root) NOPASSWD: ${ELEVATE_HELPER_PATH} devices list, ${ELEVATE_HELPER_PATH} devices apply *`,
    );
  }

  return `${MARKER}\n${lines.join("\n")}\n`;
}

function requireAccount(name: string, what: string): void {
  if (name.length > MAX_USER || !USER_RE.test(name)) {
    throw new ElevateError(
      `the ${what} ${JSON.stringify(name)} is not valid: use lowercase letters, digits, _ and - only, start with a letter or _, up to ${MAX_USER} characters`,
    );
  }
}

/** The issuer must be an https address without a user part and without a character that a file could not hold safely. */
function requireIssuer(issuer: string): string {
  const url = parseUrl(issuer);

  if (!url || !isHttpsWithoutLogin(url) || url.search || url.hash || /[\s"',\\\p{Cc}]/u.test(issuer)) {
    throw new ElevateError(
      `the issuer ${JSON.stringify(issuer)} must be an https address without quotes, commas or spaces`,
    );
  }

  return issuer;
}

/** A P-256 coordinate: base64url without padding, and exactly 32 bytes. */
function isCoordinate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === value;
}

/** The text for a status line when a path is not of the expected type. */
function wrongTypeText(actual: ElevateStat["kind"], expected: "file" | "dir"): string {
  if (actual === "link") return "a link";
  return expected === "file" ? "not a file" : "not a folder";
}

/** Exactly one EC P-256 key whose `use` is absent or `sig`. The setup makes one dedicated key, so another count is an error. */
function pickKey(items: unknown[]): Jwk {
  const keys = items.filter(
    (item): item is Record<string, unknown> =>
      isRecord(item) && item.kty === "EC" && item.crv === "P-256" && (item.use === undefined || item.use === "sig"),
  );

  if (keys.length !== 1) {
    throw new ElevateError(
      `the key list must hold exactly one EC P-256 signing key, and it holds ${keys.length}. The authentik setup makes one dedicated key for sudo approval`,
    );
  }

  const [key] = keys;
  // eslint-disable-next-line id-length -- x and y are the member names of an EC JWK
  const { kid, x, y } = key;

  if (typeof kid !== "string" || !KID_RE.test(kid)) {
    throw new ElevateError(
      "the signing key has no valid key id: use letters, digits and . _ - only, up to 128 characters",
    );
  }

  if (!isCoordinate(x) || !isCoordinate(y)) {
    throw new ElevateError("the x or y value of the signing key is not a base64url number of 32 bytes without padding");
  }

  // eslint-disable-next-line id-length -- x and y are the member names of an EC JWK
  return { kid, kty: "EC", crv: "P-256", x, y };
}
