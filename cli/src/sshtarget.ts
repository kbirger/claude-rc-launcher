import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOST_ID_RE } from "../../server/src/shared/hostid";
import { keyFingerprint } from "../../server/src/ssh/agentproto";
import {
  CONFIRM_NODES_SUFFIX,
  HAS_PROVISIONER_KEY_TEXT,
  NO_PROVISIONER_KEY_TEXT,
  parseAnswer,
} from "../../server/src/ssh/provisioner";
import type { Flags } from "./args";
import { ExitError } from "./creds";
import { HubError } from "./hub";
import type { HubClient } from "./hub";
import { isObject } from "./json";
import { approveMaintenance, asGrant } from "./sshmaintenance";
import type { MaintenanceGrant } from "./sshmaintenance";
import { ACCOUNT_RE, ADDRESS_RE, DEFAULT_PORT, parseAddFlags, SSH_TARGET_USAGE } from "./sshtargetargs";
import type { AddRequest } from "./sshtargetargs";

const POLL_MS = 2000;
const POLL_LIMIT_MS = 10 * 60 * 1000;
const BASE = "/cli/api/ssh";

export { SSH_TARGET_USAGE };

export const SSH_TARGET_UPDATE_USAGE =
  "usage: claude-rc ssh target update <id> --node <id>[,<id>...] [--yes]\n--yes confirms a new list that allows none of the addresses that work now";

export const SSH_TARGET_PROVISIONER_USAGE =
  "usage: claude-rc ssh target provisioner <id> --identity <file> [--fingerprint <f>] [--no-test]\nInstalls the provisioner key on an external linux, synology or dropbear target, or installs it again (also after the source address of the node local changed). If the hub holds a provisioner key already and the unlock method is a passkey, the command uses that key (the repair path). With a passphrase it replaces the key";

interface Unlock {
  method: "prf" | "passphrase";
  secret: string;
}

interface TargetView {
  state?: string;
  hostKey?: string;
  keyFingerprint?: string;
}

interface HostKeyLine {
  line: string;
  fingerprint: string;
}

export interface SshTargetAddOptions {
  id: string;
  flags: Flags;
  hub: HubClient;
  /** The address of the hub, for the link to the web UI. */
  hubUrl: string;
  readLine: (prompt: string) => Promise<string>;
  /** Asks for a secret and does not show what is typed. */
  readSecret: (prompt: string) => Promise<string>;
  /** Runs a program on this machine with `stdin` as its input. */
  runLocal: (argv: string[], stdin: string) => Promise<{ code: number; stderr: string; stdout?: string }>;
  out: (line: string) => void;
  /** Waits between polls. Tests replace it so that they do not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PASSPHRASE_PROMPT = "Passphrase for the SSH keys: ";

type UnlockMethod = "prf" | "passphrase";

/** The steps of `ssh target add`, one method each. The failure text of a step says whether the draft target exists. */
class TargetAdd {
  private created = false;
  private hostKey = "";
  private madeKeyFile: string | undefined;
  private readonly target: string;
  private readonly link: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly options: SshTargetAddOptions,
    private readonly request: AddRequest,
  ) {
    this.target = `${BASE}/targets/${encodeURIComponent(request.id)}`;
    this.link = `${options.hubUrl.replace(/\/+$/, "")}/settings/ssh?target=${encodeURIComponent(request.id)}`;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Runs one step. A failure names the step and says that the target stays a draft. */
  private readonly step: StepRunner = async (name, action) => {
    try {
      return await action();
    } catch (error) {
      const stay = this.created ? `. The target ${this.request.id} stays in draft on the hub` : "";
      throw new ExitError(`${name} failed: ${messageOf(error)}${stay}`, 1);
    }
  };

  async run(): Promise<void> {
    const { flags, out } = this.options;
    const method = await this.readUnlockMethod();
    await this.createTarget();
    await this.makeKey(method);
    this.hostKey = await this.pinHostKey();
    await this.installKey();
    const proof = this.proofContext(method);

    if (flags.provisioner) {
      const { account, address, port, keyFile } = this.request;
      const setUp = { ...proof, options: this.options, keyFile, link: this.link, step: this.step, isAdd: true };
      await setUpProvisioner(setUp, { address: address ?? "", account, port, hostKey: this.hostKey });
    }

    if (flags["no-test"]) return;
    await this.runTest(method);
    out(`test passed: ${this.request.id} is ready`);
    if (flags.provisioner) await proveProvisioner(proof);
  }

  private proofContext(method: UnlockMethod): ProofContext {
    const { hub, hubUrl, readSecret, out } = this.options;
    return { id: this.request.id, hub, hubUrl, method, readSecret, out, sleep: this.sleep };
  }

  /** Polls the target until `done` holds. It stops after 10 minutes. */
  private async waitFor(what: string, done: (view: TargetView) => boolean): Promise<TargetView> {
    for (let waited = 0; waited <= POLL_LIMIT_MS; waited += POLL_MS) {
      const view = await this.options.hub.request<TargetView>("GET", this.target);
      if (done(view)) return view;
      await this.sleep(POLL_MS);
    }

    throw new Error(`${what} did not happen in 10 minutes`);
  }

  /** Asks for the passphrase. Every grant needs a new unlock, so the test step asks again. */
  private async readUnlock(): Promise<Unlock> {
    const typed = await this.step("reading the passphrase", () => this.options.readSecret(PASSPHRASE_PROMPT));
    if (!typed)
      throw new ExitError(
        `reading the passphrase failed: no passphrase. The target ${this.request.id} stays in draft on the hub`,
        1,
      );
    return unlockOf(typed);
  }

  /** The unlock method is read before anything is made: a hub without SSH access stops the command at once. */
  private async readUnlockMethod(): Promise<UnlockMethod> {
    const status = await this.step("reading the SSH status", () =>
      this.options.hub.request<{ setUp?: boolean; method?: UnlockMethod }>("GET", `${BASE}/status`),
    );
    if (!status.setUp || !status.method) throw new ExitError("SSH access is not set up on the hub", 1);
    return status.method;
  }

  private async createTarget(): Promise<void> {
    const { id, type, account, nodes, address, port, portGiven, isManaged, managedHost, keyFileName } = this.request;
    const made = await this.step("creating the target", () =>
      this.options.hub.request<{ keyFile?: string }>("POST", `${BASE}/targets`, {
        id,
        systemType: type,
        account,
        nodes,
        ...(address !== undefined ? { address } : {}),
        ...(portGiven || !isManaged ? { port } : {}),
        ...(managedHost !== undefined ? { managedHost } : {}),
        ...(keyFileName !== undefined ? { keyFile: keyFileName } : {}),
      }),
    );
    this.created = true;
    this.madeKeyFile = made.keyFile;
    this.options.out(`target ${id} created`);
    // The hub picks the key file of a new managed linux target when --key-file is not given.
    if (made.keyFile !== undefined) this.options.out(`key file: ~/.ssh/${made.keyFile}`);
  }

  /** The key of the target: the hub makes it with the passphrase, or the owner makes it on the web page. */
  private async makeKey(method: UnlockMethod): Promise<void> {
    const { out, hub } = this.options;

    if (method === "passphrase") {
      const unlock = await this.readUnlock();
      const made = await this.step("creating the key", () =>
        hub.request<{ fingerprint: string }>("POST", `${this.target}/key`, { unlock }),
      );
      out(`key created (${made.fingerprint})`);
      return;
    }

    out(`open ${this.link} to unlock with your passkey`);
    const view = await this.step("waiting for the key", () => this.waitFor("the key", (item) => !!item.keyFingerprint));
    out(`key created (${view.keyFingerprint ?? ""})`);
  }

  /** Pins the host key of the target and returns its line. */
  private async pinHostKey(): Promise<string> {
    const { hub, out } = this.options;

    if (this.request.isManaged) {
      const found = await this.step("pinning the host key", () =>
        hub.request<{ keys: HostKeyLine[] }>("POST", `${this.target}/pin-managed`),
      );
      out("host key pinned");
      return found.keys[0]?.line ?? "";
    }

    const chosen = await this.chooseScannedKey();
    await this.step("pinning the host key", () => hub.request("POST", `${this.target}/pin`, { hostKey: chosen.line }));
    out("host key pinned");
    return chosen.line;
  }

  /** Scans the host key and takes the one that `--fingerprint` names, or the one that the owner confirms. */
  private async chooseScannedKey(): Promise<HostKeyLine> {
    const scanned = await this.step("scanning the host key", () =>
      this.options.hub.request<{ keys: HostKeyLine[] }>("POST", `${this.target}/scan`, { node: this.request.nodes[0] }),
    );
    if (scanned.keys.length === 0)
      throw new ExitError(
        `scanning the host key failed: no key found. The target ${this.request.id} stays in draft on the hub`,
        1,
      );
    const { fingerprint } = this.options.flags;
    return fingerprint === undefined
      ? this.confirmScannedKey(scanned.keys)
      : this.matchScannedKey(scanned.keys, fingerprint);
  }

  private matchScannedKey(keys: HostKeyLine[], fingerprint: string): HostKeyLine {
    const wanted = keys.find((item) => item.fingerprint === fingerprint);
    if (wanted) return wanted;
    throw new ExitError(
      `the host key does not match --fingerprint. Scanned: ${keys.map((item) => item.fingerprint).join(", ")}. Nothing was pinned. The target ${this.request.id} stays in draft on the hub`,
      1,
    );
  }

  /** Shows the fingerprints and asks. The ed25519 key is the one that is pinned, when there is one. */
  private async confirmScannedKey(keys: HostKeyLine[]): Promise<HostKeyLine> {
    const chosen = keys.find((item) => item.line.startsWith("ssh-ed25519 ")) ?? keys[0];
    for (const item of keys) this.options.out(`host key ${item.fingerprint}`);
    const answer = (await this.options.readLine("Do they match the target? [y/N] ")).trim().toLowerCase();
    if (answer === "y" || answer === "yes") return chosen;
    throw new ExitError(
      `the host key was not confirmed. Nothing was pinned. The target ${this.request.id} stays in draft on the hub`,
      1,
    );
  }

  /** Installs the key: the node of a managed target does it, and for an external target it runs here through ssh. */
  private async installKey(): Promise<void> {
    const sshdCheck = await this.step("installing the key", () =>
      this.request.isManaged ? this.authorizeManaged() : this.installWithSsh(),
    );
    this.options.out("key installed");
    if (sshdCheck === "skipped")
      this.options.out(
        `note: the node did not check that sshd reads ~/.ssh/${this.madeKeyFile ?? ""}. It is not root, or its version is older. If the test fails, run sudo claude-rc node sshd check on the machine.`,
      );
  }

  private async authorizeManaged(): Promise<"passed" | "skipped" | undefined> {
    const installed = await this.options.hub.request<{ sshdCheck?: "passed" | "skipped" }>(
      "POST",
      `${this.target}/authorize`,
    );
    return installed.sshdCheck;
  }

  private async installWithSsh(): Promise<undefined> {
    const { hub } = this.options;
    const { keyFile, address, account, port } = this.request;
    const pinned = (await hub.request<TargetView>("GET", this.target)).hostKey ?? this.hostKey;
    const script = await hub.request<Script>("GET", `${this.target}/provision`);
    const result = await runSsh(this.options, { keyFile, address: address ?? "", account, port, pinned, script });
    if (result.code !== 0) throw new Error(sshFailure(result, keyFile));
  }

  /** The test grant: with a passphrase it is sent from here, with a passkey the owner runs it on the web page. */
  private async runTest(method: UnlockMethod): Promise<void> {
    const { hub, out } = this.options;

    if (method === "passphrase") {
      // Every grant needs a new unlock, and the test grant is a grant.
      const unlock = await this.readUnlock();
      const result = await this.step("testing the target", () =>
        hub.request<{ ok: boolean; error?: string }>("POST", `${this.target}/test`, {
          node: this.request.nodes[0],
          unlock,
        }),
      );
      if (!result.ok)
        throw new ExitError(
          `testing the target failed: ${result.error ?? "the test did not pass"}. The target ${this.request.id} stays in draft on the hub`,
          1,
        );
      return;
    }

    out(`open ${this.link} to run the test with your passkey`);
    await this.step("waiting for the test", () => this.waitFor("the test", (item) => item.state === "ready"));
  }
}

/**
 * Adds an SSH target from the command line, with the steps of the web wizard: create the draft target, make its key,
 * pin the host key, install the key and run the test grant. The private key of `--identity` stays on this machine: only
 * `ssh` reads it, and its path never goes to the hub. A step that fails stops the command with exit code 1. The hub
 * keeps the draft target.
 */
export async function sshTargetAdd(options: SshTargetAddOptions): Promise<void> {
  await new TargetAdd(options, parseAddFlags(options.id, options.flags)).run();
}

type StepRunner = <Value>(name: string, action: () => Promise<Value>) => Promise<Value>;

interface Script {
  shell: "sh" | "powershell";
  script: string;
}

/** The text of a failed ssh run. The text of ssh can name the identity file: the path stays on this machine. */
function sshFailure(result: { code: number; stderr: string }, keyFile: string): string {
  const text = result.stderr.replaceAll(keyFile, "<identity>").trim();
  return `ssh exited with code ${result.code}${text ? `: ${text}` : ""}`;
}

/**
 * Runs a script on the target through ssh with the identity of the owner and the pinned host key. The known hosts file
 * is a temporary file with mode 600 that goes away after the run.
 */
async function runSsh(
  options: Pick<SshTargetAddOptions, "runLocal">,
  run: { keyFile: string; address: string; account: string; port: number; pinned: string; script: Script },
): Promise<{ code: number; stderr: string; stdout?: string }> {
  const command = run.script.shell === "powershell" ? "powershell -NoProfile -NonInteractive -Command -" : "sh -s";
  const folder = mkdtempSync(path.join(os.tmpdir(), "claude-rc-ssh-"));

  try {
    const knownHosts = path.join(folder, "known_hosts");
    const name = run.port === DEFAULT_PORT ? run.address : `[${run.address}]:${run.port}`;
    writeFileSync(knownHosts, `${name} ${run.pinned}\n`, { mode: 0o600 });
    chmodSync(knownHosts, 0o600);
    return await options.runLocal(
      [
        "ssh",
        "-i",
        run.keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-p",
        String(run.port),
        "--",
        `${run.account}@${run.address}`,
        command,
      ],
      run.script.script,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

interface ProofContext {
  id: string;
  hub: HubClient;
  hubUrl: string;
  method: "prf" | "passphrase";
  readSecret: (prompt: string) => Promise<string>;
  out: (line: string) => void;
  sleep: ((ms: number) => Promise<void>) | undefined;
}

interface SetUpContext extends ProofContext {
  options: Pick<SshTargetAddOptions, "runLocal">;
  keyFile: string;
  /** The link to the page of the target on the hub. */
  link: string;
  step: StepRunner;
  /** True in `add`: a failure there also means that the test did not run. */
  isAdd: boolean;
}

const unlockOf = (typed: string): Unlock => ({
  method: "passphrase",
  secret: Buffer.from(typed, "utf8").toString("base64url"),
});

/** The text that every failure after the key exists ends with, so that the owner knows how to go on. */
function repairText(id: string): string {
  return `run: claude-rc ssh target provisioner ${id} --identity <file>`;
}

const PROVISIONER_KEY_REPLACED = "the target has a provisioner key already: it is replaced";

/** Posts the provisioner key. The hub checks the passphrase before it answers 409, so a 409 means that the passphrase is right. */
async function postProvisionerKey(
  ctx: SetUpContext,
  target: string,
  body: { unlock: Unlock },
): Promise<{ fingerprint: string }> {
  const { hub, out } = ctx;
  const repair = repairText(ctx.id);

  try {
    return await hub.request<{ fingerprint: string }>("POST", `${target}/provisioner-key`, body);
  } catch (error) {
    if (!(error instanceof HubError) || error.status !== 409 || error.message !== HAS_PROVISIONER_KEY_TEXT) throw error;
    out(PROVISIONER_KEY_REPLACED);
    await hub.request("DELETE", `${target}/provisioner-key`);

    try {
      return await hub.request<{ fingerprint: string }>("POST", `${target}/provisioner-key`, body);
    } catch (again) {
      throw new Error(
        `${messageOf(again)}. The old provisioner key was removed from the hub and no new key was made. To make one, ${repair}`,
      );
    }
  }
}

/** With a passphrase the hub makes the provisioner key here. A key that exists already is replaced. */
async function createProvisionerKey(ctx: SetUpContext, target: string): Promise<void> {
  const typed = await ctx.step("reading the passphrase", () => ctx.readSecret("Passphrase for the SSH keys: "));
  if (!typed) throw new ExitError("reading the passphrase failed: no passphrase", 1);
  const made = await ctx.step("creating the provisioner key", () =>
    postProvisionerKey(ctx, target, { unlock: unlockOf(typed) }),
  );
  ctx.out(`provisioner key created (${made.fingerprint})`);
}

/** The install script, or `undefined` while the key does not exist: its route answers 409 until then. */
async function readInstallScript(hub: HubClient, target: string): Promise<Script | undefined> {
  try {
    return await hub.request<Script>("GET", `${target}/provisioner-install`);
  } catch (error) {
    if (error instanceof HubError && error.status === 409 && error.message === NO_PROVISIONER_KEY_TEXT)
      return undefined;
    throw error;
  }
}

/** With a passkey the owner makes the provisioner key on the web page. This waits for it, and returns the install script. */
async function waitForProvisionerKey(ctx: SetUpContext, target: string): Promise<Script> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let first = true;

  const script = await ctx.step("waiting for the provisioner key", async () => {
    for (let waited = 0; waited <= POLL_LIMIT_MS; waited += POLL_MS) {
      const found = await readInstallScript(ctx.hub, target);

      if (found) {
        if (first) ctx.out("the hub holds a provisioner key already: it is used");
        return found;
      }

      if (first) ctx.out(`open ${ctx.link}&provisioner=1 to make the provisioner key with your passkey`);
      first = false;
      await sleep(POLL_MS);
    }

    throw new Error("the provisioner key was not made in 10 minutes");
  });
  ctx.out("provisioner key created");
  return script;
}

/** Runs the install script on the target through ssh, and returns the path of the script and the info lines. */
async function runProvisionerScript(
  ctx: SetUpContext,
  target: string,
  script: Script,
  where: { address: string; account: string; port: number; hostKey: string },
): Promise<{ path: string; info: string[] }> {
  const pinned = (await ctx.hub.request<TargetView>("GET", target)).hostKey ?? where.hostKey;
  const result = await runSsh(ctx.options, { keyFile: ctx.keyFile, ...where, pinned, script });
  if (result.code !== 0) throw new Error(sshFailure(result, ctx.keyFile));
  const answer = parseAnswer(result.stdout ?? "");
  if (answer?.kind !== "installed") throw new Error("the install script gave no valid answer");
  // The router version adds lines with what it found (counts and the Dropbear version, no key), for the manual check.
  const info = (result.stdout ?? "")
    .split("\n")
    .slice(1)
    .filter((line) => line.startsWith("info "))
    .map((line) => line.slice("info ".length));
  return { path: answer.path, info };
}

/**
 * The provisioner key and its install on the target, with the key of the owner. The key comes first: with a passphrase
 * the hub makes it here, with a passkey the owner makes it on the web page and this command waits for it. A key that
 * exists already is replaced (a passphrase) or used (a passkey: the repair path, kept on purpose, because a passkey
 * cannot make a second key here without the browser). The install script comes from the hub. Its answer
 * holds the path of the script, which goes back to the hub. The key of the owner never goes to the hub.
 */
async function setUpProvisioner(
  ctx: SetUpContext,
  where: { address: string; account: string; port: number; hostKey: string },
): Promise<void> {
  const { id, hub, out, step } = ctx;
  const target = `${BASE}/targets/${encodeURIComponent(id)}`;
  const repair = repairText(id);
  const later = ctx.isAdd
    ? `. The test did not run: run it from the web page, or add the target again. To install the provisioner again, ${repair}`
    : `. To install the provisioner again, ${repair}`;

  /** A step after the key exists: a failure here leaves a part-way state, so the text names the repair. */
  const guarded: StepRunner = async (name, action) => {
    try {
      return await step(name, action);
    } catch (error) {
      throw new ExitError(`${messageOf(error)}${later}`, 1);
    }
  };

  let script: Script | undefined;

  if (ctx.method === "passphrase") await createProvisionerKey(ctx, target);
  else script = await waitForProvisionerKey(ctx, target);

  const toRun =
    script ??
    (await guarded("reading the install script", () => hub.request<Script>("GET", `${target}/provisioner-install`)));
  const installed = await guarded("installing the provisioner", () => runProvisionerScript(ctx, target, toRun, where));
  await guarded("storing the provisioner", () =>
    hub.request("POST", `${target}/provisioner-installed`, { script: installed.path }),
  );
  for (const line of installed.info) out(line);
  out(`provisioner installed: ${installed.path}`);
}

/** Proves the chain: the hub runs the maintenance install through the provisioner key, with one approval. */
async function proveProvisioner(ctx: ProofContext): Promise<void> {
  const target = `${BASE}/targets/${encodeURIComponent(ctx.id)}`;
  const repair = `The provisioner is installed. To try the proof again after the request ends, run: claude-rc ssh target provisioner ${ctx.id} --identity <file>`;

  try {
    const reply = await ctx.hub.request<unknown>("POST", `${target}/reinstall`);
    const grant = isObject(reply) ? asGrant(reply.maintenance) : undefined;
    if (!grant) throw new Error("the hub gave no maintenance grant");
    await approveMaintenance(grant, ctx);
  } catch (error) {
    throw new ExitError(`testing the provisioner failed: ${messageOf(error)}. ${repair}`, 1);
  }

  ctx.out(`provisioner works: ${ctx.id} can change its node list with one approval`);
}

type ProvisionerView = TargetView & {
  address?: string;
  account?: string;
  port?: number;
  systemType?: string;
  managedHost?: string;
};

/** Checks the id and the flags. This command takes only `--identity`, `--fingerprint` and `--no-test`. Returns the key file. */
function checkProvisionerFlags(id: string, flags: Flags): string {
  const fail = (reason: string) => new ExitError(`${SSH_TARGET_PROVISIONER_USAGE}\n${reason}`, 1);
  if (!HOST_ID_RE.test(id)) throw fail("the target id is not valid");
  for (const name of ["type", "address", "account", "node", "managed", "key-file", "port", "provisioner"] as const)
    if (flags[name] !== undefined) throw fail(`--${name} is not used by this command`);
  if (flags.identity === undefined || flags.identity === "") throw new ExitError(SSH_TARGET_PROVISIONER_USAGE, 1);
  return path.resolve(flags.identity);
}

/** A managed target and a windows target have no provisioner key. */
function checkProvisionerKind(view: ProvisionerView): void {
  if (view.managedHost !== undefined) throw new ExitError("a managed target has no provisioner key", 1);
  if (view.systemType === "windows")
    throw new ExitError("a windows target has no provisioner key: the script needs sh", 1);
}

/** Where to log in. The hub's values must have the form of an address and of an account name. */
function readLogin(view: ProvisionerView): { address: string; account: string } {
  const { address, account } = view;
  if (address === undefined || !ADDRESS_RE.test(address) || account === undefined || !ACCOUNT_RE.test(account))
    throw new ExitError("the hub gave no valid address and account for the target", 1);
  return { address, account };
}

/** The target must be an external one that has a key and a pinned host key, and the hub must know where it is. */
function checkProvisionerTarget(
  id: string,
  view: ProvisionerView,
): { address: string; account: string; port: number; hostKey: string } {
  checkProvisionerKind(view);
  if (!view.keyFingerprint)
    throw new ExitError(`the target ${id} has no key yet: finish its add first (make and install the key)`, 1);
  if (!view.hostKey)
    throw new ExitError(
      `the target ${id} has no pinned host key: pin its host key first (add the target again, or use the web page)`,
      1,
    );
  return { ...readLogin(view), port: view.port ?? DEFAULT_PORT, hostKey: view.hostKey };
}

/** With `--fingerprint`, the pinned host key must be the one that the owner expects. */
function checkPinnedFingerprint(hostKey: string, expected: string | undefined): void {
  if (expected === undefined) return;
  const blob = hostKey.split(" ")[1] ?? "";
  const actual = keyFingerprint(new Uint8Array(Buffer.from(blob, "base64")));
  if (actual !== expected)
    throw new ExitError(`the pinned host key does not match --fingerprint (it is ${actual}). Nothing was installed`, 1);
}

/**
 * `claude-rc ssh target provisioner <id> --identity <file>`: installs the provisioner key on an external target that
 * exists, or installs it again. The target needs a pinned host key. The key of the owner stays on this machine.
 */
export async function sshTargetProvisioner(options: SshTargetAddOptions): Promise<void> {
  const { id, flags, hub, out } = options;
  const keyFile = checkProvisionerFlags(id, flags);
  const target = `${BASE}/targets/${encodeURIComponent(id)}`;

  const step: StepRunner = async (name, action) => {
    try {
      return await action();
    } catch (error) {
      throw new ExitError(`${name} failed: ${messageOf(error)}`, 1);
    }
  };

  const status = await step("reading the SSH status", () =>
    hub.request<{ setUp?: boolean; method?: "prf" | "passphrase" }>("GET", `${BASE}/status`),
  );
  if (!status.setUp || !status.method) throw new ExitError("SSH access is not set up on the hub", 1);
  const view = await step("reading the target", () => hub.request<ProvisionerView>("GET", target));
  const where = checkProvisionerTarget(id, view);
  checkPinnedFingerprint(where.hostKey, flags.fingerprint);

  const proof = {
    id,
    hub,
    hubUrl: options.hubUrl,
    method: status.method,
    readSecret: options.readSecret,
    out,
    sleep: options.sleep,
  };
  const link = `${options.hubUrl.replace(/\/+$/, "")}/settings/ssh?target=${encodeURIComponent(id)}`;
  await setUpProvisioner({ ...proof, options, keyFile, link, step, isAdd: false }, where);
  if (flags["no-test"]) return;
  await proveProvisioner(proof);
}

export interface SshTargetUpdateOptions {
  id: string;
  flags: Flags;
  hub: HubClient;
  /** The address of the hub, for the link to the web UI. */
  hubUrl: string;
  /** Asks for a secret and does not show what is typed. */
  readSecret: (prompt: string) => Promise<string>;
  out: (line: string) => void;
  /** Waits between polls. Tests replace it so that they do not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
}

interface UpdatedTarget {
  nodes?: string[] | undefined;
  managedHost?: string | undefined;
  installLine?: string | undefined;
  lineUpdated?: boolean | undefined;
  pushed?: boolean | undefined;
  systemType?: string | undefined;
  keyFingerprint?: string | undefined;
}

/** A Dropbear line has no address limit, so a change of the nodes does not change it. */
const ROUTER_SAME_LINE = "the key line on the router stays the same, because Dropbear does not limit a key by address";

const updateUsage = (reason: string) => new ExitError(`${SSH_TARGET_UPDATE_USAGE}\n${reason}`, 1);

const NODES_LATE_TEXT = "some nodes could not be told about the change. They get it when they connect again";

/** The list of `--node`, checked before any call. */
function parseUpdateNodes(id: string, flags: Flags): string[] {
  if (!HOST_ID_RE.test(id)) throw updateUsage("the target id is not valid");
  if (flags.node === undefined) throw new ExitError(SSH_TARGET_UPDATE_USAGE, 1);
  const nodes = flags.node.split(",");
  if (!nodes.every((node) => HOST_ID_RE.test(node))) throw updateUsage("--node must list host ids");
  const repeated = nodes.find((node, index) => nodes.indexOf(node) !== index);
  if (repeated !== undefined) throw updateUsage(`the node id "${repeated}" is named more than once in --node`);
  return nodes;
}

/** The unlock method is read before the change, so a failure there leaves nothing waiting on the hub. Only a 202 needs it. */
async function readUpdateMethod(hub: HubClient): Promise<UnlockMethod | undefined> {
  try {
    const status = await hub.request<{ method?: UnlockMethod }>("GET", `${BASE}/status`);
    return status.method === "prf" || status.method === "passphrase" ? status.method : undefined;
  } catch (error) {
    throw new ExitError(`reading the SSH status failed: ${messageOf(error)}`, 1);
  }
}

/** Sends the new list. The answer is a maintenance grant (202) or the target. */
async function sendNodeList(hub: HubClient, id: string, nodes: string[], confirm: boolean): Promise<unknown> {
  try {
    return await hub.request<unknown>("PATCH", `${BASE}/targets/${encodeURIComponent(id)}`, {
      nodes,
      ...(confirm ? { confirm: true } : {}),
    });
  } catch (error) {
    if (error instanceof HubError && error.status === 409 && error.message.endsWith(CONFIRM_NODES_SUFFIX))
      throw new ExitError(
        `updating the target failed: ${error.message.slice(0, -CONFIRM_NODES_SUFFIX.length)}. Nothing was changed. To go on, run the command again with --yes`,
        1,
      );
    throw new ExitError(`updating the target failed: ${messageOf(error)}`, 1);
  }
}

/** A polled grant (passkey) carries no target: the system type is read from the hub. */
async function approvedSystemType(hub: HubClient, id: string, done: MaintenanceGrant): Promise<string | undefined> {
  if (done.target?.systemType !== undefined) return done.target.systemType;
  return hub
    .request<{ systemType?: string }>("GET", `${BASE}/targets/${encodeURIComponent(id)}`)
    .then((view) => view.systemType)
    .catch(() => undefined);
}

/** Prints the result of an approved change. */
async function reportApprovedChange(
  options: SshTargetUpdateOptions,
  done: MaintenanceGrant,
  nodes: string[],
): Promise<void> {
  const { id, hub, out } = options;
  out(`target ${id} nodes: ${(done.target?.nodes ?? done.maintenance?.toNodes ?? nodes).join(", ")}`);
  const systemType = await approvedSystemType(hub, id, done);
  out(systemType === "dropbear" ? ROUTER_SAME_LINE : "the key line on the machine was updated");
  if (done.pushed === false) out(NODES_LATE_TEXT);
}

/** The target has a provisioner: the owner approves the grant, and the hub then changes the key line and the list. */
async function finishApprovedChange(
  options: SshTargetUpdateOptions,
  grant: MaintenanceGrant,
  method: UnlockMethod | undefined,
  nodes: string[],
): Promise<void> {
  const { id, hub, out } = options;
  out(`target ${id}: the change waits for the approval of the owner. Nothing has changed yet`);

  try {
    if (method === undefined) throw new Error("SSH access is not set up");
    const done = await approveMaintenance(grant, {
      hub,
      hubUrl: options.hubUrl,
      method,
      readSecret: options.readSecret,
      out,
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    await reportApprovedChange(options, done, nodes);
  } catch (error) {
    throw new ExitError(`updating the target failed: ${messageOf(error)}`, 1);
  }
}

/** The fields of the target that the answer of the hub can carry. A field of another type counts as missing. */
function readUpdatedTarget(reply: unknown): UpdatedTarget {
  const fields = isObject(reply) ? reply : {};
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);

  return {
    nodes: Array.isArray(fields.nodes)
      ? fields.nodes.filter((node): node is string => typeof node === "string")
      : undefined,
    managedHost: text(fields.managedHost),
    installLine: text(fields.installLine),
    lineUpdated: flag(fields.lineUpdated),
    pushed: flag(fields.pushed),
    systemType: text(fields.systemType),
    keyFingerprint: text(fields.keyFingerprint),
  };
}

/** What the owner must know about the key line on the machine. */
function keyLineLines(id: string, updated: UpdatedTarget): string[] {
  if (updated.installLine !== undefined)
    return [
      "The key line of the target changed. On the target machine, replace the old line that ends with",
      `claude-rc:${id} with this line:`,
      updated.installLine,
    ];
  if (updated.lineUpdated === true) return ["the key line on the machine was updated"];
  if (updated.systemType === "dropbear" && updated.keyFingerprint !== undefined) return [ROUTER_SAME_LINE];
  if (updated.managedHost !== undefined) return ["the target has no key yet, so it has no key line on the machine"];
  return [];
}

/**
 * `claude-rc ssh target update <id> --node <ids> [--yes]`: replaces the list of nodes of a target. The hub answers in
 * one of two shapes. For a target with a provisioner it answers 202 with a maintenance grant: nothing has changed yet,
 * the owner approves the grant, and the hub then changes the key line on the machine and stores the list. This command
 * waits for that approve (a passphrase typed here, or a passkey on the web page) and prints the result. For every other
 * target the answer is the target: an external target gets the new key line to install by hand, and for a managed
 * target the hub has changed the line already. `--yes` confirms a list that allows none of the addresses that work now.
 */
export async function sshTargetUpdate(options: SshTargetUpdateOptions): Promise<void> {
  const { id, flags, hub, out } = options;
  const nodes = parseUpdateNodes(id, flags);
  const method = await readUpdateMethod(hub);
  const reply = await sendNodeList(hub, id, nodes, !!flags.yes);
  const grant = isObject(reply) ? asGrant(reply.maintenance) : undefined;

  if (grant) {
    await finishApprovedChange(options, grant, method, nodes);
    return;
  }

  const updated = readUpdatedTarget(reply);
  out(`target ${id} nodes: ${(updated.nodes ?? nodes).join(", ")}`);
  if (updated.pushed === false) out(NODES_LATE_TEXT);
  for (const line of keyLineLines(id, updated)) out(line);
}
