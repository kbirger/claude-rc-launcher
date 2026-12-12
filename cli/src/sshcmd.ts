import { connect } from "node:net";
import { ExitError } from "./creds";
import { isObject } from "./json";

/** The message when the control socket of the instance is not known. */
export const SSH_OFF_MESSAGE = "SSH access is not turned on for this instance";

/**
 * Sends one line to the control socket of the node and returns the answer line. The commands talk to the node of the
 * instance and not to the hub, so they need no login.
 */
export async function askControl(control: string, message: object, token?: string): Promise<Record<string, unknown>> {
  if (control.startsWith("\\\\.\\pipe\\")) return askPipe(control, token, message);
  let buffer = "";

  let settle: (line: string) => void = () => {};

  let fail: (error: Error) => void = () => {};

  const answer = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  const socket = await Bun.connect({
    unix: control,
    socket: {
      open: (connection) => {
        connection.write(`${JSON.stringify(message)}\n`);
      },
      data: (connection, chunk) => {
        buffer += Buffer.from(chunk).toString("utf8");
        const end = buffer.indexOf("\n");
        if (end === -1) return;
        settle(buffer.slice(0, end));
        connection.end();
      },
      close: () => {
        fail(new Error("the node closed the connection without an answer"));
      },
      error: (_connection, error) => {
        fail(error);
      },
    },
  }).catch((error: unknown) => {
    throw new ExitError(`cannot reach the SSH control socket ${control}: ${(error as Error).message}`, 1);
  });

  try {
    const parsed: unknown = JSON.parse(await answer);
    if (typeof parsed !== "object" || parsed === null) throw new ExitError("the node sent a bad answer", 1);
    const result = parsed as Record<string, unknown>;
    if (result.ok !== true)
      throw new ExitError(typeof result.error === "string" ? result.error : "the node refused the request", 1);

    return result;
  } finally {
    socket.end();
  }
}

/** The reason that a refused answer gives. */
const refusalText = (answer: unknown): string =>
  isObject(answer) && typeof answer.error === "string" ? answer.error : "the node refused the request";

/** One answer line of the node. A line that is not JSON, or that the node refused, is an `ExitError`. */
function parseControlLine(line: string): Record<string, unknown> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ExitError("the node sent a bad answer", 1);
  }

  if (typeof parsed !== "object" || parsed === null) throw new ExitError("the node sent a bad answer", 1);
  if (isObject(parsed) && parsed.ok === true) return parsed;
  throw new ExitError(refusalText(parsed), 1);
}

/** Takes the place of a promise callback until the promise gives the real one. */
function notWaiting(): void {
  // nothing to settle yet
}

/** The answer of the `sudo` op: two lines. The first goes to `onFirst`, and the second is the result. */
class TwoLineAnswer {
  readonly done: Promise<Record<string, unknown>>;
  private buffer = "";
  private seen = 0;
  private settle: (value: Record<string, unknown>) => void = notWaiting;
  private reject: (error: Error) => void = notWaiting;

  constructor(private readonly onFirst: (first: Record<string, unknown>) => void) {
    this.done = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
  }

  fail(error: Error): void {
    this.reject(error);
  }

  /** Reads each complete line once. A bad or refused line ends the wait. */
  feed(chunk: Uint8Array, connection: { end: () => void }): void {
    this.buffer += Buffer.from(chunk).toString("utf8");

    for (let end = this.buffer.indexOf("\n"); end !== -1; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);

      let result: Record<string, unknown>;

      try {
        result = parseControlLine(line);
      } catch (error) {
        this.reject(error instanceof Error ? error : new ExitError("the node sent a bad answer", 1));
        connection.end();
        return;
      }

      this.seen += 1;

      if (this.seen === 1) {
        this.onFirst(result);
        continue;
      }

      this.settle(result);
      connection.end();
      return;
    }
  }
}

/**
 * Like `askControl`, for an op that answers with two lines (the `sudo` op). `onFirst` gets the first line when it is
 * `{ok:true}`, for example to print a link. The result is the second line. A refusal in either line is an
 * `ExitError` with the text of the node. With a token, `control` is the shared pipe of a Windows node and every line
 * carries the token. Without one, it is the Unix socket of the instance on a Linux node.
 */
export async function askControlTwice(
  control: string,
  message: object,
  onFirst: (first: Record<string, unknown>) => void,
  token?: string,
): Promise<Record<string, unknown>> {
  const answer = new TwoLineAnswer(onFirst);
  if (token !== undefined) return askPipeTwice(control, { ...message, token }, answer);

  const socket = await Bun.connect({
    unix: control,
    socket: {
      open: (connection) => {
        connection.write(`${JSON.stringify(message)}\n`);
      },
      data: (connection, chunk) => {
        answer.feed(chunk, connection);
      },
      close: () => {
        answer.fail(new ExitError("the node closed the connection", 1));
      },
      error: (_connection, error) => {
        answer.fail(error);
      },
    },
  }).catch((error: unknown) => {
    throw new ExitError(
      `cannot reach the SSH control socket ${control}: ${error instanceof Error ? error.message : String(error)}`,
      1,
    );
  });

  try {
    return await answer.done;
  } finally {
    socket.end();
  }
}

/** The two-line answer over the shared pipe of a Windows node. `line` already holds the token. */
async function askPipeTwice(pipe: string, line: object, answer: TwoLineAnswer): Promise<Record<string, unknown>> {
  const socket = connect(pipe);
  const connection = {
    end: () => {
      socket.end();
    },
  };
  socket.on("connect", () => socket.write(`${JSON.stringify(line)}\n`));
  socket.on("data", (chunk: Buffer) => {
    answer.feed(new Uint8Array(chunk), connection);
  });
  socket.on("close", () => {
    answer.fail(new ExitError("the node closed the connection", 1));
  });
  socket.on("error", (error) => {
    answer.fail(new ExitError(`cannot reach the SSH control pipe ${pipe}: ${error.message}`, 1));
  });

  try {
    return await answer.done;
  } finally {
    socket.destroy();
  }
}

/** The control channel of a Windows node: a named pipe, with the token of the instance in every line. */
function askPipe(pipe: string, token: string | undefined, message: object): Promise<Record<string, unknown>> {
  if (!token) throw new ExitError(SSH_OFF_MESSAGE, 1);

  return new Promise((resolve, reject) => {
    let buffer = "";
    let done = false;
    const socket = connect(pipe);

    const finish = (error: Error | undefined, value?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? {});
    };

    socket.on("connect", () => socket.write(`${JSON.stringify({ ...message, token })}\n`));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end === -1) return;

      try {
        finish(undefined, parseControlLine(buffer.slice(0, end)));
      } catch (error) {
        finish(error instanceof ExitError ? error : new ExitError("the node sent a bad answer", 1));
      }
    });
    socket.on("close", () => {
      finish(new ExitError("the node closed the connection without an answer", 1));
    });
    socket.on("error", (error) => {
      finish(new ExitError(`cannot reach the SSH control pipe ${pipe}: ${error.message}`, 1));
    });
  });
}

/** Prints one line for each target that the owner may ask for. */
export async function sshTargets(options: {
  control: string;
  token?: string;
  out: (line: string) => void;
}): Promise<void> {
  const answer = await askControl(options.control, { op: "targets" }, options.token);
  const targets = (answer.targets ?? []) as { id: string; account: string; address: string }[];
  if (targets.length === 0) options.out("no targets");
  for (const target of targets) options.out(`${target.id}  ${target.account}@${target.address}`);
}

/** Asks for access to a target, waits for the approval, then prints `approved`, the end time, the paths and the ssh command. */
export async function sshRequest(options: {
  control: string;
  token?: string;
  targetId: string;
  minutes?: number;
  reason?: string;
  out: (line: string) => void;
}): Promise<void> {
  options.out("waiting for approval");
  const answer = await askControl(
    options.control,
    {
      op: "request",
      targetId: options.targetId,
      ...(options.minutes === undefined ? {} : { minutes: options.minutes }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    },
    options.token,
  );
  options.out("approved");
  const ends = typeof answer.endsAt === "number" ? new Date(answer.endsAt) : undefined;
  if (ends && !Number.isNaN(ends.getTime())) options.out(`access ends at ${ends.toISOString()}`);
  options.out(`socket: ${String(answer.socket)}`);
  options.out(`config: ${String(answer.config)}`);
  // A Windows node names the checked client. Another `ssh` on the PATH (the one of Git for Windows) can fail with the pipe.
  const program = typeof answer.ssh === "string" ? `"${answer.ssh}"` : "ssh";
  options.out(`${program} -F ${String(answer.config)} ${options.targetId}`);
}
