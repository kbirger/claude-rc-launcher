import { statSync } from "node:fs";
import { createConnection } from "node:net";
import { applyResultOf, OLD_HELPER, signerListingOf } from "../../sudo";
import type { ApplyOutcome, ElevateSigners, SignerListing } from "../../sudo";

/** The named pipe of the elevate service. */
export const ELEVATE_PIPE = "\\\\.\\pipe\\claude-rc-elevate";

/** The config of the elevate service: a fixed path that the service reads (elevate/wiring_windows.go). */
export const WIN_ELEVATE_CONFIG = "C:\\ProgramData\\claude-rc-elevate\\elevate.json";

/**
 * Whether the file at `path` is there. Only a file that is surely missing (ENOENT, ENOTDIR) counts as absent: a file
 * that the service account may not read is still there, so that a node with sudo is never taken for one without.
 */
export function filePresent(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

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
  refused?: unknown;
  signers?: unknown;
}

const errorText = (answer: Answer, fallback: string) => (typeof answer.error === "string" ? answer.error : fallback);

/** The outcome of a `devices-apply` answer. `refused: true` marks a final refusal of the ticket. */
function outcomeOf(answer: Answer | null): ApplyOutcome {
  if (answer?.ok === false) {
    const error = errorText(answer, "the elevate service failed");

    return answer.refused === true ? { error, refused: true } : { error };
  }

  const result = answer?.ok === true ? applyResultOf(answer.result) : undefined;

  return result ? { result } : { error: "the elevate service gave an unknown answer" };
}

/**
 * The listing of a `devices-list` answer. A service from before the device signers reads the line as a run request
 * and refuses its form with a `message:` error: it has no device signers.
 */
function listingOf(answer: Answer | null): SignerListing {
  if (answer?.ok === true) return signerListingOf(answer.signers);
  const error = answer ? errorText(answer, "") : "";
  if (error.startsWith("message:")) return { kind: "none", reason: OLD_HELPER };

  return { kind: "unavailable", reason: error || "the elevate service gave an unknown answer" };
}

/**
 * The signers of a Windows node: the elevate service, through its pipe. `configPresent` says whether elevate.json is
 * there: without it the node has no sudo, and with it a missing pipe is a service that is stopped or restarts.
 */
export class WinElevateSigners implements ElevateSigners {
  constructor(
    private readonly call: ElevateCall,
    private readonly configPresent: () => boolean,
  ) {}

  async list(): Promise<SignerListing> {
    if (!this.configPresent()) return { kind: "none", reason: "the elevate service is not set up" };

    try {
      return listingOf((await this.call({ op: "devices-list" })) as Answer | null);
    } catch (error) {
      return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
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
