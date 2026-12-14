import { createConnection } from "node:net";
import { applyResultOf, signerListOf } from "../../sudo";
import type { ApplyOutcome, ElevateSigners, SignerList } from "../../sudo";

/** The named pipe of the elevate service. */
export const ELEVATE_PIPE = "\\\\.\\pipe\\claude-rc-elevate";

const CALL_TIMEOUT_MS = 30_000;

/** One request to the elevate service: one JSON line out, one JSON line back. */
export type ElevateCall = (request: unknown) => Promise<unknown>;

/** Reads the first line of what the service sent. Throws when there is none or it is not JSON. */
function answerOf(received: string): unknown {
  const line = received.split("\n")[0]?.trim() ?? "";
  if (line === "") throw new Error("the elevate service gave no answer");

  try {
    return JSON.parse(line);
  } catch {
    throw new Error("the elevate service answer is not JSON");
  }
}

/** The call of one pipe. `path` is the pipe name, or any path that node:net can connect to. */
export function elevatePipeCall(path: string = ELEVATE_PIPE): ElevateCall {
  return (request) =>
    new Promise((resolve, reject) => {
      const socket = createConnection(path);
      let received = "";
      socket.setTimeout(CALL_TIMEOUT_MS, () => {
        socket.destroy(new Error("the elevate service did not answer in time"));
      });
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on("data", (chunk: string) => {
        received += chunk;
      });
      socket.on("error", reject);
      socket.on("close", () => {
        try {
          resolve(answerOf(received));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
}

interface Answer {
  ok?: unknown;
  result?: unknown;
  error?: unknown;
  signers?: unknown;
}

/** The outcome of a `devices-apply` answer. */
function outcomeOf(answer: Answer | null): ApplyOutcome {
  if (answer?.ok === false) return { error: typeof answer.error === "string" ? answer.error : "refused" };
  const result = answer?.ok === true ? applyResultOf(answer.result) : undefined;

  return result ? { result } : { error: "the elevate service gave an unknown answer" };
}

/** The signers of a Windows node: the elevate service, through its pipe. */
export class WinElevateSigners implements ElevateSigners {
  constructor(private readonly call: ElevateCall = elevatePipeCall()) {}

  async list(): Promise<SignerList | undefined> {
    try {
      const answer = (await this.call({ op: "devices-list" })) as Answer | null;

      return answer?.ok === true ? signerListOf(answer.signers) : undefined;
    } catch {
      return undefined;
    }
  }

  async apply(ticket: string): Promise<ApplyOutcome> {
    try {
      return outcomeOf((await this.call({ op: "devices-apply", ticket })) as Answer | null);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
