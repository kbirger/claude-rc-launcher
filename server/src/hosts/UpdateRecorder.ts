import { isObject } from "../shared/requests";
import type { UpdateReport, UpdateTracker } from "../updates";

const REPORT_STATUSES: readonly string[] = ["restarting", "up-to-date", "clients-only", "failed"];

export interface UpdateRecorderDeps {
  tracker: UpdateTracker;
  /** The call that reads the version of a node. */
  probe(host: string): Promise<string | undefined>;
  /** The version of the hub, for an update of the hub itself. */
  hubVersion: string;
}

const describe = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

/** The report of an answer with an error status: the error of the body, else the status text, else the status code. */
function failureOf(res: Response, body: unknown): { status: "failed"; error: string } {
  const errorText = isObject(body) && typeof body.error === "string" ? body.error : undefined;
  return { status: "failed", error: errorText ?? (res.statusText || `update answered ${res.status}`) };
}

async function reportOf(res: Response): Promise<UpdateReport | { status: "failed"; error: string }> {
  let body: unknown;

  try {
    body = await res.json();
  } catch {
    body = undefined;
  }

  if (res.status >= 400) return failureOf(res, body);

  if (isObject(body) && typeof body.status === "string" && REPORT_STATUSES.includes(body.status))
    return body as unknown as UpdateReport;
  return { status: "failed", error: "unexpected answer from the host" };
}

/** Records each update of a machine: who started it, from which version, and how it ended. A failure here never fails the update. */
export class UpdateRecorder {
  constructor(private readonly deps: UpdateRecorderDeps) {}

  /** Writes the start of an update. False when another update owns the entry or when nothing was written. */
  async begin(host: string, startedBy: string): Promise<boolean> {
    try {
      const from =
        host === "local" ? this.deps.hubVersion : ((await this.deps.probe(host).catch(() => undefined)) ?? "unknown");
      return await this.deps.tracker.begin(host, startedBy, from);
    } catch (caught) {
      console.error(`update record failed: ${describe(caught)}`);
      return false;
    }
  }

  /** Writes the end of an update from the answer to the browser. The answer is read from a clone and is never changed. */
  async finish(host: string, answer: Response): Promise<void> {
    try {
      await this.deps.tracker.finish(host, await reportOf(answer.clone()));
    } catch (caught) {
      console.error(`update record failed: ${describe(caught)}`);
    }
  }
}
