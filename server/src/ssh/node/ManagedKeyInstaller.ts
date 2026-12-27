import { readFile } from "node:fs/promises";
import type { RunAsCheck } from "../../instances";
import { adminEntry } from "../../shared/adminentry";
import { HttpError } from "../../shared/HttpError";
import type { KeyedQueue } from "../../shared/KeyedQueue";
import { MANAGED_KEY_FILE } from "../constants";
import { needsSshdCheck } from "../keyfile";
import { ADMIN_REFUSED, deprovisionScript, provisionScript } from "../provision";
import type { Script } from "../provision";
import type { SystemType } from "../TargetStore";
import { SshdDropinError } from "./SshdDropin";

// The hub asks a managed node to add or remove the key line of a target in the `authorized_keys` list of an account.
// The node runs a provisioning script as that account. The routes in `ssh/api/node.ts` check the body, call
// `ManagedKeyInstaller` and map a `ManagedKeyError` to its status.

// The hub waits 10 seconds for a removal. The script itself stops sooner. A removal that waits behind another script of
// the same account can still show `failed` and remove the line later. That is harmless, because the key is deleted already.
export const DEAUTHORIZE_TIMEOUT_MS = 8_000;

/** Runs a provisioning script as the account. `timeoutMs` is `undefined` for the default time limit of the runner. */
export type RunAs = (
  account: string,
  script: Script,
  timeoutMs?: number,
) => Promise<{ code: number; stderr: string; stdout?: string }>;

/**
 * Whether sshd reads `~/.ssh/<keyFile>` for the account. `skipped`: the node cannot ask sshd, because it is not root.
 * `match-block`: the global list holds the file, but a Match block gives the account another list. It throws when
 * sshd cannot answer.
 */
export type SshdReads = (account: string, keyFile: string) => Promise<"passed" | "skipped" | "missing" | "match-block">;

/** The sshd check of an install. `not-needed`: the install uses `authorized_keys`, or is not for a Linux target. */
export type SshdCheckResult = "passed" | "skipped" | "not-needed";

/** A rule of the managed routes refused a request, or the script failed. The routes answer with `status`. */
export class ManagedKeyError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 500,
    message: string,
  ) {
    super(message);
    this.name = "ManagedKeyError";
  }
}

export interface ManagedKeyDeps {
  runAs: RunAs;
  /** The accounts that may get a key line: a key gives a login as the account, as a session does. */
  accounts: RunAsCheck;
  /** The sshd host key file. */
  hostKeyFile: string;
  /** Asks sshd whether it reads a key file. Only an install of a Linux target into another file than `authorized_keys` asks. */
  sshdReads: SshdReads;
  /** One run for an account at a time. */
  queue: KeyedQueue;
}

export interface AuthorizeInput {
  account: string;
  systemType: SystemType;
  /** A checked key line. */
  line: string;
  keyFile?: string;
}

export interface DeauthorizeInput {
  account: string;
  systemType: SystemType;
  /** The checked base64 key blob of the line to remove. */
  key: string;
  /** The id of the target: the comment of the line. */
  id: string;
  keyFile?: string;
}

/** The managed key lines of a node: the host key of its sshd, and the add and the removal of a key line. */
/** The error to throw for an sshd check that failed. An `HttpError` or a `ManagedKeyError` keeps its status. */
function sshdCheckFailure(error: unknown, keyFile: string): Error {
  if (error instanceof HttpError || error instanceof ManagedKeyError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof SshdDropinError && error.code === "bad-account") return new ManagedKeyError(400, detail);
  // The check runs before the script, so the key line is not written. The install words do not belong here.
  const reason = detail.replace(/\s*Nothing was changed\.\s*$/, "").replace(/\.$/, "");
  return new ManagedKeyError(
    500,
    `cannot check that sshd reads ~/.ssh/${keyFile}: ${reason}. The key line was not written.`,
  );
}

/** The error to throw for a script that failed. */
function scriptFailure({ code, stderr }: { code: number; stderr: string }): ManagedKeyError {
  const failure = stderr.trim();
  if (failure.includes("no profile for account")) return new ManagedKeyError(400, failure);
  if (failure.includes(ADMIN_REFUSED)) return new ManagedKeyError(403, failure);
  return new ManagedKeyError(500, failure || `the script exited with code ${code}`);
}

/** Gives the answer of sshd when it reads the file, else throws the 400 that tells the owner what to change. */
function requireSshdReads(
  answer: Awaited<ReturnType<SshdReads>>,
  account: string,
  keyFile: string,
): "passed" | "skipped" {
  // The install command changes the global list only, so it cannot help an account with a Match block.
  if (answer === "match-block") {
    throw new ManagedKeyError(
      400,
      `A Match block in the sshd configuration sets another AuthorizedKeysFile list for ${account}. The owner must add .ssh/${keyFile} to the list of that Match block on this machine.`,
    );
  }

  if (answer !== "missing") return answer;

  // The install command adds only the managed file to the list of sshd. Another file needs an edit by the owner.
  if (keyFile === MANAGED_KEY_FILE) {
    throw new ManagedKeyError(
      400,
      `sshd does not read ~/.ssh/${keyFile} for ${account}. Run on this machine: sudo claude-rc node sshd install`,
    );
  }

  throw new ManagedKeyError(
    400,
    `~/.ssh/${keyFile} is not in the AuthorizedKeysFile list of sshd for ${account}. The owner must add .ssh/${keyFile} to that list on this machine.`,
  );
}

export class ManagedKeyInstaller {
  constructor(private readonly deps: ManagedKeyDeps) {}

  /** The first line of the host key file as `<type> <base64>`, without the comment. 404 when it is not Ed25519. */
  async hostKey(): Promise<string> {
    let text: string;

    try {
      text = await readFile(this.deps.hostKeyFile, "utf8");
    } catch {
      throw new ManagedKeyError(404, "sshd has no ed25519 host key");
    }

    const [type, key] = (text.split("\n")[0] ?? "").trim().split(/\s+/);
    if (type !== "ssh-ed25519" || !key) throw new ManagedKeyError(404, "sshd has no ed25519 host key");
    return `${type} ${key}`;
  }

  /**
   * Adds the key line to the list of the account. An install of a Linux target into a key file other than
   * `authorized_keys` first checks that sshd reads that file. The check runs in the queue of the account, before the
   * script, so a failed check writes nothing. An account that the run-as policy does not allow is a 403.
   */
  async authorize(input: AuthorizeInput): Promise<SshdCheckResult> {
    const { account, systemType, keyFile } = input;
    const script = this.installScript(input);
    let check: SshdCheckResult = "not-needed";

    await this.run(account, script, undefined, async () => {
      if (keyFile !== undefined && needsSshdCheck(systemType, keyFile)) check = await this.checkSshd(account, keyFile);
    });
    return check;
  }

  /**
   * The install script of an account that the run-as policy allows. On Windows, a login as an administrator has the full
   * rights of the account, so it needs the `(admin)` entry. Only the script can tell whether the account is one.
   */
  private installScript({ account, systemType, line, keyFile }: AuthorizeInput): Script {
    const { accounts } = this.deps;

    if (systemType !== "windows") {
      accounts.check(account);
      return provisionScript(systemType, line, { keyFile });
    }

    const refuseAdmin = !accounts.allows(adminEntry(account));
    if (refuseAdmin) accounts.check(account);
    return provisionScript(systemType, line, { account, refuseAdmin });
  }

  /**
   * Removes the key line of a target. The run-as policy does not limit it: a removal only takes access away, and an
   * account that left the policy must not keep its line. The match is by blob and comment, because `from=` can
   * change after the install.
   */
  async deauthorize(input: DeauthorizeInput): Promise<"removed" | "not-found"> {
    const { account, systemType, key, id, keyFile } = input;
    const script = deprovisionScript(systemType, key, id, systemType === "windows" ? { account } : { keyFile });
    const { stdout } = await this.run(account, script, DEAUTHORIZE_TIMEOUT_MS);
    const result = (stdout ?? "").trim();
    if (result !== "removed" && result !== "not-found") throw new ManagedKeyError(500, "the script gave no result");
    return result;
  }

  /** The check of `authorize`. sshd that does not read the file is a 400. A failed check is a 500, an `HttpError` keeps its status. */
  private async checkSshd(account: string, keyFile: string): Promise<"passed" | "skipped"> {
    let answer: Awaited<ReturnType<SshdReads>>;

    try {
      answer = await this.deps.sshdReads(account, keyFile);
    } catch (error) {
      throw sshdCheckFailure(error, keyFile);
    }

    return requireSshdReads(answer, account, keyFile);
  }

  /**
   * Runs the script in the queue of the account, after `before` when it is given. A script that fails is a 400 for an
   * unknown profile, a 403 for an administrator that the policy does not allow, else a 500.
   */
  private async run(
    account: string,
    script: Script,
    timeoutMs: number | undefined,
    before?: () => Promise<void>,
  ): Promise<{ code: number; stderr: string; stdout?: string }> {
    const outcome = await this.deps.queue.run(account, async () => {
      await before?.();
      return this.deps.runAs(account, script, timeoutMs);
    });
    if (outcome.code !== 0) throw scriptFailure(outcome);
    return outcome;
  }
}
