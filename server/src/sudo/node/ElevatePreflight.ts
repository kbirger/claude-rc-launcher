import type { ElevateMachine, ElevateUi } from "./ElevateInstaller";
import { ElevateError } from "./errors";

// The checks that `elevate install` runs before it changes anything: does this machine have what the helper needs, and
// does sudo read /etc/sudoers.d at all. Without the include line, the sudoers line of the install would have no effect,
// so the preflight offers to add it. Adding it also turns on every file that already sits in /etc/sudoers.d, so the
// offer names those files, and `visudo -cf` checks the new /etc/sudoers together with everything that it includes.

export const SUDOERS_PATH = "/etc/sudoers";
export const SUDOERS_DIR = "/etc/sudoers.d";
const SUDOERS_MODE = 0o440;
const LOG_SOCKET = "/dev/log";
const PASSWD = "/etc/passwd";
const GROUP = "/etc/group";
/** The folders that the install writes. A read-only system (Fedora Silverblue, NixOS) fails here. */
const WRITTEN = ["/usr/local/libexec", "/etc", "/var/lib"];
const MIN_SUDO = [1, 8, 0] as const;
/**
 * sudo-rs, the Rust sudo that newer Ubuntu releases ship, reads the same sudoers file, sets SUDO_USER and SUDO_UID,
 * and supports `sudo -n -l <command>`. Sudo approval ran on sudo-rs 0.2.13.
 */
const MIN_SUDO_RS = [0, 2, 0] as const;
/** `@includedir` came with sudo 1.9.1. Older versions read the same line written as `#includedir`. sudo-rs reads both. */
const AT_INCLUDE_SINCE = [1, 9, 1] as const;
/** An active include of /etc/sudoers.d. `#includedir` is a directive, not a comment. `# includedir` is a comment. */
const INCLUDE_RE = /^[#@]includedir\s+\/etc\/sudoers\.d\/?\s*$/;
/** sudo skips a file in an include folder whose name holds a dot or ends with `~`. */
const SKIPPED_NAME_RE = /\.|~$/;

type Triple = readonly [number, number, number];

/** The sudo of the machine: the original sudo or sudo-rs, and its version. */
export interface SudoVersion {
  kind: "sudo" | "sudo-rs";
  version: Triple;
}

export interface PreflightAccounts {
  /** The session users. The helper finds them in /etc/passwd. */
  users: string[];
  /** The run-as users. The helper also reads their groups from /etc/group. */
  runAs: string[];
}

export interface SudoersPlan {
  /** False when /etc/sudoers already reads /etc/sudoers.d. */
  needed: boolean;
  /** The line to add, `@includedir /etc/sudoers.d` or `#includedir /etc/sudoers.d`. */
  line: string;
  /** The files in /etc/sudoers.d that sudo reads once the line is there. */
  activated: string[];
}

export interface PreflightOptions {
  fixSudoers?: boolean;
  interactive?: boolean;
}

const compare = (left: Triple, right: Triple): number => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

/** `Sudo version 1.9.15p5` gives sudo 1.9.15. `sudo-rs 0.2.13-0ubuntu1.2` gives sudo-rs 0.2.13. */
export function parseSudoVersion(text: string): SudoVersion | undefined {
  const rust = /^sudo-rs (\d+)\.(\d+)\.(\d+)/m.exec(text);
  if (rust) return { kind: "sudo-rs", version: [Number(rust[1]), Number(rust[2]), Number(rust[3])] };
  const match = /Sudo version (\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? { kind: "sudo", version: [Number(match[1]), Number(match[2]), Number(match[3])] } : undefined;
}

/** True when an active line of the sudoers text includes /etc/sudoers.d. */
export function readsSudoersDir(text: string): boolean {
  return text.split("\n").some((line) => INCLUDE_RE.test(line.trim()));
}

/** Why this sudo cannot be used, or `undefined` when it is new enough. */
function sudoVersionProblem(version: SudoVersion | undefined): string | undefined {
  if (!version) return "sudo is not installed, or `sudo -V` gives no version of sudo or sudo-rs";
  const minimum = version.kind === "sudo-rs" ? MIN_SUDO_RS : MIN_SUDO;
  if (compare(version.version, minimum) >= 0) return undefined;
  return `${version.kind} ${version.version.join(".")} is too old: ${version.kind} ${minimum.join(".")} or later is needed`;
}

/** The passwd entries: name and primary group id. */
function passwdEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();

  for (const line of text.split("\n")) {
    const parts = line.split(":");
    if (parts.length >= 4 && parts[0]) entries.set(parts[0], parts[3] ?? "");
  }

  return entries;
}

function groupIds(text: string): Set<string> {
  return new Set(text.split("\n").map((line) => line.split(":")[2] ?? ""));
}

const decode = (data: Uint8Array | undefined): string => (data ? new TextDecoder().decode(data) : "");

/** What a `visudo` that refused a file said. */
export function visudoDetail(check: { code: number; stdout: string; stderr: string }): string {
  return check.stderr.trim() || check.stdout.trim() || `exit code ${check.code}`;
}

/** The sudoers text with the include line at the end. */
function withIncludeLine(text: string, line: string): string {
  return `${text}${text.endsWith("\n") || text === "" ? "" : "\n"}\n# Added by claude-rc-launcher elevate install\n${line}\n`;
}

/**
 * Decides whether the include line may be added: `--fix-sudoers`, or a yes to the question of `--interactive`.
 * Without either it stops, and nothing is changed.
 */
export async function approveSudoers(plan: SudoersPlan, options: PreflightOptions, ui: ElevateUi): Promise<void> {
  if (!plan.needed) return;
  const activated =
    plan.activated.length > 0
      ? ` sudo then also reads these files, which it ignores today: ${plan.activated.join(", ")}.`
      : "";
  ui.out(
    `${SUDOERS_PATH} does not read ${SUDOERS_DIR}, so the sudoers line of the install would have no effect.${activated}`,
  );
  if (options.fixSudoers) return;

  if (options.interactive && ui.ask) {
    const answer = await ui.ask(`Add "${plan.line}" to ${SUDOERS_PATH}? A backup is kept. [y/N] `);
    if (answer.trim().toLowerCase() === "y") return;
    throw new ElevateError(`${SUDOERS_PATH} was not changed, so nothing was installed`);
  }

  throw new ElevateError(
    `${SUDOERS_PATH} does not read ${SUDOERS_DIR}. Nothing was changed. Pass --fix-sudoers to add "${plan.line}", ` +
      `pass --interactive to be asked, or add the line yourself with visudo`,
  );
}

/** Checks the machine before an install, and adds the include line of /etc/sudoers.d when it is allowed. */
export class ElevatePreflight {
  constructor(private readonly machine: ElevateMachine) {}

  /**
   * Every check runs, and one error lists all the failures, so that one run shows everything to fix. Nothing is
   * changed. Gives the version of sudo.
   */
  async checkSystem(accounts: PreflightAccounts): Promise<SudoVersion> {
    const cpuProblem = this.cpuProblem();
    const version = parseSudoVersion((await this.machine.sudoVersion()) ?? "");
    const sudoProblem = sudoVersionProblem(version);
    const visudoProblem = this.visudoProblem();
    const socketProblem = await this.logSocketProblem();

    const problems = [cpuProblem, sudoProblem, visudoProblem, socketProblem].filter((problem) => problem !== undefined);
    problems.push(...(await this.accountProblems(accounts)));
    problems.push(...(await this.unwritableFolderProblems()));

    if (problems.length > 0 || !version) {
      throw new ElevateError(
        `this machine cannot run the sudo helper. Nothing was changed:\n${problems.map((line) => `- ${line}`).join("\n")}`,
      );
    }

    return version;
  }

  /** What the include line needs. It reads only. */
  async planSudoers(sudo: SudoVersion): Promise<SudoersPlan> {
    const text = decode(await this.machine.readFile(SUDOERS_PATH));
    const at = sudo.kind === "sudo-rs" || compare(sudo.version, AT_INCLUDE_SINCE) >= 0;
    const line = `${at ? "@" : "#"}includedir ${SUDOERS_DIR}`;
    if (readsSudoersDir(text)) return { needed: false, line, activated: [] };
    const names = (await this.machine.listDir(SUDOERS_DIR)) ?? [];
    const activated = names.filter((name) => !SKIPPED_NAME_RE.test(name)).map((name) => `${SUDOERS_DIR}/${name}`);
    return { needed: true, line, activated };
  }

  /**
   * Adds the include line: a copy of /etc/sudoers with the line at the end goes through `visudo -cf`, which also reads
   * the included files, the old file is kept as a backup, and the copy moves into place. Gives the backup path.
   */
  async addInclude(plan: SudoersPlan, now: Date = new Date()): Promise<string | undefined> {
    if (!plan.needed) return undefined;
    const old = await this.machine.readFile(SUDOERS_PATH);
    if (old === undefined) throw new ElevateError(`cannot read ${SUDOERS_PATH}. Nothing was changed`);
    const added = withIncludeLine(decode(old), plan.line);
    const temp = await this.machine.writeTemp(SUDOERS_PATH, added, SUDOERS_MODE);

    try {
      const check = await this.machine.visudo(temp);

      if (check.code !== 0) {
        throw new ElevateError(
          `visudo refused ${SUDOERS_PATH} with the include line, so it was not changed: ${visudoDetail(check)}`,
        );
      }

      const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
      const backup = `${SUDOERS_PATH}.bak-claude-rc-${stamp}`;
      const backupTemp = await this.machine.writeTemp(backup, old, SUDOERS_MODE);
      await this.machine.rename(backupTemp, backup);
      await this.machine.rename(temp, SUDOERS_PATH);
      return backup;
    } catch (error) {
      await this.machine.removeFile(temp).catch(() => undefined);
      throw error;
    }
  }

  private visudoProblem(): string | undefined {
    return this.machine.hasVisudo() ? undefined : "visudo is not installed, so the sudoers file cannot be checked";
  }

  private cpuProblem(): string | undefined {
    const cpu = this.machine.arch();
    if (cpu === "x64" || cpu === "arm64") return undefined;
    return `the CPU architecture ${cpu} has no helper build (x64 or arm64)`;
  }

  private async logSocketProblem(): Promise<string | undefined> {
    if (await this.machine.isSocket(LOG_SOCKET)) return undefined;
    return `${LOG_SOCKET} is not a socket, and the helper refuses to run a command without its audit line. Run systemd-journald or a syslog daemon`;
  }

  private async unwritableFolderProblems(): Promise<string[]> {
    const problems: string[] = [];

    for (const folder of WRITTEN) {
      if (!(await this.machine.writable(folder))) {
        problems.push(`${folder} cannot be written (a read-only system, such as Fedora Silverblue or NixOS)`);
      }
    }

    return problems;
  }

  private async accountProblems(accounts: PreflightAccounts): Promise<string[]> {
    const problems: string[] = [];
    const passwd = passwdEntries(decode(await this.machine.readFile(PASSWD)));
    const groups = groupIds(decode(await this.machine.readFile(GROUP)));
    const hint = "the helper reads only /etc/passwd and /etc/group, so LDAP or sssd accounts do not work";

    for (const name of accounts.users) {
      if (!passwd.has(name)) problems.push(`the session user ${name} is not in ${PASSWD} (${hint})`);
    }

    for (const name of accounts.runAs) {
      const gid = passwd.get(name);
      if (gid === undefined) problems.push(`the run-as user ${name} is not in ${PASSWD} (${hint})`);
      else if (!groups.has(gid))
        problems.push(`the group ${gid} of the run-as user ${name} is not in ${GROUP} (${hint})`);
    }

    return problems;
  }
}
