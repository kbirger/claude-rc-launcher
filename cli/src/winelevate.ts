// The run step of `claude-rc sudo` on a Windows node: one exchange with the elevate service over its named pipe.
// `bun:ffi` loads inside a function, so this file imports on Linux.
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { ExitError } from "./creds";
import { isObject } from "./json";

/** The named pipe of the elevate service. */
export const ELEVATE_PIPE = String.raw`\\.\pipe\claude-rc-elevate`;

/** The name of the elevate service in the service manager. */
export const ELEVATE_SERVICE = "claude-rc-elevate";

const NOT_SET_UP_MESSAGE = "sudo requests are not set up on this node";
const BAD_ANSWER_MESSAGE = "the elevate service sent a bad answer";
const STD_OUTPUT_HANDLE = -11;
const STD_ERROR_HANDLE = -12;

/** The helper next to this program: the installer puts both in one folder. */
export function windowsHelperPath(): string {
  return join(dirname(process.execPath), "claude-rc-elevate.exe");
}

/** True when the elevate service runs. `sc.exe query` exits 0 for a stopped service too, so the state decides. */
export async function elevateServiceRunning(): Promise<boolean> {
  try {
    const child = Bun.spawn(["sc.exe", "query", ELEVATE_SERVICE], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 && /:\s*4\s+RUNNING\b/.test(text);
  } catch {
    return false;
  }
}

/** The values of the stdout and stderr handles of this process. */
export interface StdHandles {
  stdout: number;
  stderr: number;
}

/** The handle values that `GetStdHandle` gives this process. */
export async function processStdHandles(): Promise<StdHandles> {
  const { dlopen } = await import("bun:ffi");
  const { symbols } = dlopen("kernel32.dll", { GetStdHandle: { args: ["i32"], returns: "u64" } });
  return {
    stdout: Number(symbols.GetStdHandle(STD_OUTPUT_HANDLE)),
    stderr: Number(symbols.GetStdHandle(STD_ERROR_HANDLE)),
  };
}

/** A handle value that can name an open handle: not 0 (none) and not INVALID_HANDLE_VALUE, which reads as 2^64 - 1. */
function isHandle(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Sends the ticket and the values of this process's stdout and stderr handles to the elevate service, and waits until
 * the command ends. The service copies the two handles, so the command writes straight to this process's output.
 * The connection stays open while the command runs: when this process ends, the service ends the command. Returns the
 * exit code of the command, or throws an `ExitError` with the text of the service.
 */
export async function runElevatedWindows(
  token: string,
  options: { pipe?: string; stdHandles?: () => Promise<StdHandles> } = {},
): Promise<number> {
  const handles = await (options.stdHandles ?? processStdHandles)();
  if (!isHandle(handles.stdout) || !isHandle(handles.stderr))
    throw new ExitError("this process has no stdout or stderr handle: redirect the output to a file", 1);
  const answer = await exchange(options.pipe ?? ELEVATE_PIPE, {
    ticket: token,
    stdout: handles.stdout,
    stderr: handles.stderr,
  });
  return exitOf(answer);
}

/** The exit code of an answer line, or the `ExitError` of its error. */
function exitOf(line: string): number {
  let answer: unknown;

  try {
    answer = JSON.parse(line);
  } catch {
    throw new ExitError(BAD_ANSWER_MESSAGE, 1);
  }

  if (!isObject(answer)) throw new ExitError(BAD_ANSWER_MESSAGE, 1);
  if (answer.ok === true && Number.isSafeInteger(answer.exit)) return answer.exit as number;
  if (answer.ok === false && typeof answer.error === "string") throw new ExitError(answer.error, 1);
  throw new ExitError(BAD_ANSWER_MESSAGE, 1);
}

/** Writes one line to the pipe and resolves with the first answer line. */
function exchange(pipe: string, message: object): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let done = false;
    let connected = false;
    const socket = connect(pipe);

    const finish = (error: Error | undefined, line?: string) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(line ?? "");
    };

    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(message)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end !== -1) finish(undefined, buffer.slice(0, end));
    });
    socket.on("close", () => {
      finish(new ExitError("the elevate service closed the connection without an answer", 1));
    });
    socket.on("error", (error) => {
      const text = connected
        ? `the connection to the elevate service failed: ${error.message}`
        : `${NOT_SET_UP_MESSAGE}: cannot reach the elevate service: ${error.message}`;
      finish(new ExitError(text, 1));
    });
  });
}
