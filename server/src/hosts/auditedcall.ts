import { HostError } from "./client";

/** The audit lines for one call to a node: one for an answer, one for a call that failed with the status of the hub. */
export interface AuditLines<Reply> {
  answered(reply: Reply): string;
  failed(status: number): string;
}

/** Runs a call to a node and writes one audit line for the way that it ended. An error is written, then thrown again. */
export async function runAudited<Reply>(call: () => Promise<Reply>, lines: AuditLines<Reply>): Promise<Reply> {
  try {
    const reply = await call();
    console.log(lines.answered(reply));
    return reply;
  } catch (err) {
    console.log(lines.failed(err instanceof HostError ? 502 : 500));
    throw err;
  }
}
