import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { ExitError } from "./creds";
import { askControlTwice } from "./sshcmd";

/** The helper that builds a request and, with a ticket, runs the approved command as root. */
export const ELEVATE_HELPER = "/usr/local/libexec/claude-rc-elevate";

export const SUDO_USAGE = "usage: claude-rc sudo [--reason <text>] [--runas <user>] -- <command> [<argument>...]";

const SUDO_OFF_MESSAGE = "sudo requests are off for this instance";
const NOT_SET_UP_MESSAGE = "sudo requests are not set up on this node";
const LINUX_ONLY_MESSAGE = "claude-rc sudo works only on Linux nodes";
const BAD_REQUEST_MESSAGE = "claude-rc-elevate gave an answer that is not a request";
const NO_MATCH_MESSAGE = "the ticket does not match this request";
const noSudoersLine = (user: string) =>
  `this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user ${user}`;

/** The arguments of the sudoers check: the sudoers line allows `run *`, so any one argument stands for the ticket. */
export const SUDO_CHECK_ARGV = ["-n", "-l", ELEVATE_HELPER, "run", "x"];

export interface SudoDeps {
  environ: Record<string, string | undefined>;
  /** The platform of this machine. The default is `process.platform`. */
  platform?: NodeJS.Platform;
  /** Runs the helper and keeps its output. It rejects when the program cannot start. */
  runHelper: (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * True when `sudo` lets this user run the helper without a password (`sudo -n -l <helper> run x` exits 0). Without
   * it, the command would fail only after the owner approved.
   */
  canRunHelper: () => Promise<boolean>;
  /** The name of the account that runs this process. */
  userName: () => string;
  /** Sends one message to the control socket. Calls `onLink` with the link, then resolves with the ticket answer. */
  askControl: (
    control: string,
    message: Record<string, unknown>,
    onLink: (link: string) => void,
  ) => Promise<Record<string, unknown>>;
  /** Runs `sudo` with the arguments, with the input and output of this process. Resolves with its exit code. */
  runSudo: (argv: string[]) => Promise<number>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** The real process calls. */
export function defaultSudoDeps(
  environ: Record<string, string | undefined>,
  io: { out: (line: string) => void; err: (line: string) => void },
): SudoDeps {
  return {
    environ,
    async runHelper(argv) {
      const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return { code, stdout, stderr };
    },
    async canRunHelper() {
      try {
        const child = Bun.spawn(["sudo", ...SUDO_CHECK_ARGV], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });

        return (await child.exited) === 0;
      } catch {
        return false;
      }
    },
    userName: () => userInfo().username,
    askControl: (control, message, onLink) =>
      askControlTwice(control, message, (first) => {
        if (typeof first.link === "string") onLink(first.link);
      }),
    async runSudo(argv) {
      const child = Bun.spawn(["sudo", ...argv], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });

      return child.exited;
    },
    ...io,
  };
}

/**
 * The `nonce` claim of a token, read without a check of the signature. The helper checks the token in full. This
 * check only stops the command from running a ticket that the node gave for another request.
 */
function nonceOf(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return undefined;

  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null || !("nonce" in claims)) return undefined;
    return typeof claims.nonce === "string" ? claims.nonce : undefined;
  } catch {
    return undefined;
  }
}

/** Asks the owner to approve one command, waits, then runs it as root. Returns the exit code of the process. */
export async function sudoCommand(args: string[], deps: SudoDeps): Promise<number> {
  const separator = args.indexOf("--");
  const command = separator === -1 ? [] : args.slice(separator + 1);

  let flags: { reason?: string | undefined; runas?: string | undefined } = {};
  let positionals: string[] = [];

  try {
    const parsed = parseArgs({
      args: separator === -1 ? args : args.slice(0, separator),
      allowPositionals: true,
      strict: true,
      options: { reason: { type: "string" }, runas: { type: "string" } },
    });
    flags = parsed.values;
    positionals = parsed.positionals;
  } catch {
    deps.err(SUDO_USAGE);
    return 2;
  }

  if (separator === -1 || command.length === 0 || positionals.length > 0) {
    deps.err(SUDO_USAGE);
    return 2;
  }

  try {
    if ((deps.platform ?? process.platform) !== "linux") throw new ExitError(LINUX_ONLY_MESSAGE, 1);
    const control = deps.environ.CLAUDE_RC_SSH_CONTROL;
    if (!control) throw new ExitError(SUDO_OFF_MESSAGE, 1);

    const helper = await deps
      .runHelper([
        ELEVATE_HELPER,
        "request",
        ...(flags.runas === undefined ? [] : ["--runas", flags.runas]),
        "--",
        ...command,
      ])
      .catch(() => {
        throw new ExitError(NOT_SET_UP_MESSAGE, 1);
      });

    if (helper.code !== 0) {
      const text = helper.stderr.trim();
      throw new ExitError(text === "" ? `claude-rc-elevate failed with code ${helper.code}` : text, 1);
    }

    // The request is one base64url line. Anything else is not sent to the node.
    const nonce = helper.stdout.replace(/\n$/, "");
    if (!/^[A-Za-z0-9_-]+$/.test(nonce)) throw new ExitError(BAD_REQUEST_MESSAGE, 1);
    if (!(await deps.canRunHelper())) throw new ExitError(noSudoersLine(deps.userName()), 1);

    const answer = await deps.askControl(
      control,
      { op: "sudo", nonce, ...(flags.reason === undefined ? {} : { reason: flags.reason }) },
      (link) => {
        deps.err(`waiting for approval: ${link}`);
      },
    );
    if (typeof answer.token !== "string" || answer.token === "") throw new ExitError("the node sent a bad answer", 1);
    if (nonceOf(answer.token) !== nonce) throw new ExitError(NO_MATCH_MESSAGE, 1);

    return await deps.runSudo(["-n", ELEVATE_HELPER, "run", answer.token]);
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    deps.err(error.message);

    return error.code;
  }
}
