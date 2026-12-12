import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { ExitError } from "./creds";
import { askControlTwice } from "./sshcmd";
import { elevateServiceRunning, runElevatedWindows, windowsHelperPath } from "./winelevate";

/** The helper that builds a request and, with a ticket, runs the approved command as root. */
export const ELEVATE_HELPER = "/usr/local/libexec/claude-rc-elevate";

export const SUDO_USAGE =
  "usage: claude-rc sudo [--reason <text>] [--runas <user>] (-- <command> [<argument>...] | --script <file>)";

/** The shell of `--script`. The script text becomes the argument of `-c`, so the owner reads the whole script. */
export const SCRIPT_SHELL = "/bin/bash";

/** The session has no control socket: the node never gave it the variable. The node's own "off" answer is another text. */
const NO_CONTROL_MESSAGE =
  "this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. Turn on sudo requests for the instance and restart it, or run the command in a session of that instance";
const NOT_SET_UP_MESSAGE = "sudo requests are not set up on this node";
const OTHER_PLATFORM_MESSAGE = "claude-rc sudo works only on Linux and Windows nodes";
const NO_SCRIPT_ON_WINDOWS =
  "--script is not supported on Windows: name the program, for example cmd.exe /c or powershell -NoProfile -Command";
const NO_RUNAS_ON_WINDOWS = "--runas is not supported on Windows: the command runs as SYSTEM";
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
  /** The path of the helper. The default is `ELEVATE_HELPER`, the Linux path. */
  elevateHelper?: string;
  /** Runs the helper and keeps its output. It rejects when the program cannot start. */
  runHelper: (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * On Linux, true when `sudo` lets this user run the helper without a password (`sudo -n -l <helper> run x` exits 0).
   * On Windows, true when the elevate service runs. Without it, the command would fail only after the owner approved.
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
  /** Windows only: runs the ticket through the elevate service with this process's output. Resolves with the exit code. */
  runElevated?: (token: string) => Promise<number>;
  /** Reads the file of `--script`. It rejects when the file cannot be read. */
  readScript: (path: string) => Promise<Uint8Array>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** The process calls of this machine. */
export function processSudoDeps(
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
    readScript: async (path) => new Uint8Array(await Bun.file(path).arrayBuffer()),
    ...io,
    ...(process.platform === "win32" ? windowsSudoDeps(environ) : {}),
  };
}

/** The calls that differ on a Windows node: the helper path, the service check, the token of the pipe and the run. */
function windowsSudoDeps(environ: Record<string, string | undefined>): Partial<SudoDeps> {
  return {
    elevateHelper: windowsHelperPath(),
    canRunHelper: elevateServiceRunning,
    askControl: (control, message, onLink) =>
      askControlTwice(
        control,
        message,
        (first) => {
          if (typeof first.link === "string") onLink(first.link);
        },
        environ.CLAUDE_RC_SSH_TOKEN,
      ),
    runElevated: (token) => runElevatedWindows(token),
  };
}

/**
 * The text of a `--script` file. The text goes into the request as it is, so it must be UTF-8 without a NUL: a NUL
 * cannot be part of an argument, and other bytes would not show on the approval page as they run.
 */
async function scriptText(path: string, deps: SudoDeps): Promise<string> {
  let data: Uint8Array;

  try {
    data = await deps.readScript(path);
  } catch (error) {
    throw new ExitError(`cannot read the script ${path}: ${error instanceof Error ? error.message : String(error)}`, 1);
  }

  let text: string;

  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new ExitError(`the script ${path} is not UTF-8 text`, 1);
  }

  if (text.includes("\0")) throw new ExitError(`the script ${path} holds a NUL byte`, 1);
  if (text.trim() === "") throw new ExitError(`the script ${path} is empty`, 1);
  return text;
}

/** The payload of a token of three parts, or `undefined` when it cannot be read. */
function claimsOf(token: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return undefined;

  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return claims;
  } catch {
    return undefined;
  }
}

/**
 * The `nonce` claim of a token, read without a check of the signature. The helper checks the token in full. This
 * check only stops the command from running a ticket that the node gave for another request.
 */
function nonceOf(token: string): string | undefined {
  const claims = claimsOf(token);
  if (typeof claims !== "object" || claims === null || !("nonce" in claims)) return undefined;
  return typeof claims.nonce === "string" ? claims.nonce : undefined;
}

/** What `claude-rc sudo` was asked: the command, or a script, and the optional reason and user. */
interface SudoRequest {
  /** The words after `--`. Empty with `--script`: the shell and the script text are added later. */
  command: string[];
  reason: string | undefined;
  runas: string | undefined;
  script: string | undefined;
}

/** The arguments of `claude-rc sudo` itself, and the command after `--`. */
function splitAtSeparator(args: string[]): { own: string[]; command: string[]; hasSeparator: boolean } {
  const separator = args.indexOf("--");
  if (separator === -1) return { own: args, command: [], hasSeparator: false };
  return { own: args.slice(0, separator), command: args.slice(separator + 1), hasSeparator: true };
}

/** Reads the arguments. Anything but exactly one of `-- <command>` and `--script <file>` gives `undefined`: the usage error. */
function parseSudoArgs(args: string[]): SudoRequest | undefined {
  const { own, command, hasSeparator } = splitAtSeparator(args);

  try {
    const { values, positionals } = parseArgs({
      args: own,
      allowPositionals: true,
      strict: true,
      options: { reason: { type: "string" }, runas: { type: "string" }, script: { type: "string" } },
    });
    const hasScript = values.script !== undefined;
    if (positionals.length > 0 || hasSeparator === hasScript || (hasSeparator && command.length === 0))
      return undefined;
    return { command, reason: values.reason, runas: values.runas, script: values.script };
  } catch {
    return undefined;
  }
}

/** Runs the request mode of the helper. Its answer must be one base64url line. */
async function helperRequest(deps: SudoDeps, args: string[]): Promise<string> {
  const helper = await deps.runHelper([deps.elevateHelper ?? ELEVATE_HELPER, "request", ...args]).catch(() => {
    throw new ExitError(NOT_SET_UP_MESSAGE, 1);
  });

  if (helper.code !== 0) {
    const text = helper.stderr.trim();
    throw new ExitError(text === "" ? `claude-rc-elevate failed with code ${helper.code}` : text, 1);
  }

  // Anything but one base64url line is not sent to the node.
  const nonce = helper.stdout.replace(/\n$/, "");
  if (!/^[A-Za-z0-9_-]+$/.test(nonce)) throw new ExitError(BAD_REQUEST_MESSAGE, 1);
  return nonce;
}

/** Asks the helper for the request of the command. The request is one base64url line, and this user must be allowed to run the helper. */
async function requestNonce(deps: SudoDeps, request: SudoRequest): Promise<string> {
  const runas = request.runas === undefined ? [] : ["--runas", request.runas];
  const nonce = await helperRequest(deps, [...runas, "--", ...request.command]);
  if (!(await deps.canRunHelper())) throw new ExitError(noSudoersLine(deps.userName()), 1);
  return nonce;
}

/** Sends the request to the node, prints the link, and returns the ticket after the owner approved. */
async function askOwner(deps: SudoDeps, control: string, nonce: string, reason: string | undefined): Promise<string> {
  const answer = await deps.askControl(
    control,
    { op: "sudo", nonce, ...(reason === undefined ? {} : { reason }) },
    (link) => {
      deps.err(`waiting for approval: ${link}`);
    },
  );
  if (typeof answer.token !== "string" || answer.token === "") throw new ExitError("the node sent a bad answer", 1);
  if (nonceOf(answer.token) !== nonce) throw new ExitError(NO_MATCH_MESSAGE, 1);
  return answer.token;
}

/** The control socket of the node. Without it, the session has no link to its node. */
function controlOf(deps: SudoDeps): string {
  const control = deps.environ.CLAUDE_RC_SSH_CONTROL;
  if (!control) throw new ExitError(NO_CONTROL_MESSAGE, 1);
  return control;
}

/** The steps after the arguments are right: the checks, the request, the approval and the run. */
async function runSudoRequest(request: SudoRequest, deps: SudoDeps): Promise<number> {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return runWindowsRequest(request, deps);
  if (platform !== "linux") throw new ExitError(OTHER_PLATFORM_MESSAGE, 1);
  if (request.script !== undefined) request.command.push(SCRIPT_SHELL, "-c", await scriptText(request.script, deps));
  const control = controlOf(deps);

  const nonce = await requestNonce(deps, request);
  const token = await askOwner(deps, control, nonce, request.reason);
  return deps.runSudo(["-n", ELEVATE_HELPER, "run", token]);
}

/**
 * The steps on a Windows node. The command runs as SYSTEM in the System32 folder, so `--runas` and `--script` have
 * no meaning there. The service check comes first: without the service, no request reaches the owner.
 */
async function runWindowsRequest(request: SudoRequest, deps: SudoDeps): Promise<number> {
  if (request.script !== undefined) throw new ExitError(NO_SCRIPT_ON_WINDOWS, 2);
  if (request.runas !== undefined) throw new ExitError(NO_RUNAS_ON_WINDOWS, 2);
  const control = controlOf(deps);
  if (!deps.runElevated || !(await deps.canRunHelper())) throw new ExitError(NOT_SET_UP_MESSAGE, 1);

  const nonce = await helperRequest(deps, ["--", ...request.command]);
  const token = await askOwner(deps, control, nonce, request.reason);
  return deps.runElevated(token);
}

/** Asks the owner to approve one command, waits, then runs it as root. Returns the exit code of the process. */
export async function sudoCommand(args: string[], deps: SudoDeps): Promise<number> {
  const request = parseSudoArgs(args);

  if (!request) {
    deps.err(SUDO_USAGE);
    return 2;
  }

  try {
    return await runSudoRequest(request, deps);
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    deps.err(error.message);

    return error.code;
  }
}
