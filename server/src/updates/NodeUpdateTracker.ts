import type { HubBus } from "../hosts";
import { normalizeVersion } from "../shared/versions";
import type { UpdateTracker } from "./tracker";
import type { ComponentResult, UpdateReport } from "./updater";
import type { UpdateEntry, UpdateRecord } from "./UpdateRecord";

/** A `running` entry older than this no longer blocks a new update. */
const STALE_MS = 600_000;

export const UNKNOWN_REASON = "the node did not answer with the new version within 90 seconds";

export interface TrackerOptions {
  record: UpdateRecord;
  hubVersion: string;
  probe(host: string): Promise<string | undefined>;
  /**
   * Gives `host.presence`: a presence that says the node is online with the target version settles the wait at once.
   * The poll stays as the fallback.
   */
  bus?: Pick<HubBus, "subscribe">;
  now?: () => Date;
  waitMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Aborts when the hub stops. Each wait for a node then ends at once, with no more probe and no write. */
  signal?: AbortSignal;
}

type Patch = Partial<UpdateEntry> & { status: UpdateEntry["status"] };

/** One wait for a node to come back: the host, the report that started it, the run that owns the entry, and the warning. */
interface NodeWaitRun {
  host: string;
  report: UpdateReport;
  token: number;
  warning: Partial<UpdateEntry>;
}

/** Whether a wait has ended, and a way to end it, and to wake what sleeps in it. */
interface Wait {
  finished(): boolean;
  end(): void;
  ended: Promise<void>;
}

function newWait(): Wait {
  let done = false;
  let wake!: () => void;
  const ended = new Promise<void>((resolve) => (wake = resolve));

  return {
    finished: () => done,
    end: () => {
      done = true;
      wake();
    },
    ended,
  };
}

const same = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && normalizeVersion(left) === normalizeVersion(right);

const toOf = (report: { to?: string | undefined }) => (report.to !== undefined ? { to: report.to } : {});

/** The id of the later authentik checks, when they are all that the warning is about. */
function authentikCheckOf(parts: (ComponentResult | undefined)[]): Partial<UpdateEntry> {
  const [only, ...others] = parts.filter((part) => part?.status === "failed");
  // The report of a node is not trusted.
  return others.length === 0 && typeof only?.check === "string" ? { authentikCheck: only.check } : {};
}

/** The warning of the record: each optional part of the update that failed (the sudo helper, the authentik blueprint). */
function warningOf(report: UpdateReport | { status: "failed"; error: string }): Partial<UpdateEntry> {
  const parts: [string, ComponentResult | undefined][] = [
    ["sudo helper", "helper" in report ? report.helper : undefined],
    ["authentik", "authentik" in report ? report.authentik : undefined],
  ];
  const failed = parts
    .filter(([, part]) => part?.status === "failed")
    .map(([name, part]) => `${name}: ${part?.error ?? "failed"}`);
  if (failed.length === 0) return {};
  return { warning: failed.join("; "), ...authentikCheckOf(parts.map(([, part]) => part)) };
}

const logWriteFailure = (message: string) => (error: unknown) => {
  console.error(`${message}: ${error instanceof Error ? error.message : String(error)}`);
};

/**
 * Writes the result of each update into the record. A restart of a node is settled in the background by asking
 * the node for its version; a restart of the hub itself is settled by `reconcileHub` in the next process.
 */
export class NodeUpdateTracker implements UpdateTracker {
  /** The run that owns the entry of each host; a wait of an older run stops without writing. */
  private readonly tokens = new Map<string, number>();
  private counter = 0;
  private readonly now: () => Date;
  private readonly waitMs: number;
  private readonly intervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: TrackerOptions) {
    this.now = options.now ?? (() => new Date());
    this.waitMs = options.waitMs ?? 90_000;
    this.intervalMs = options.intervalMs ?? 2_000;
    // Raw timer: the default one-shot sleep between two tries. Tests give their own.
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async begin(host: string, startedBy: string, from: string): Promise<boolean> {
    const date = this.now();
    const wrote = await this.options.record.setIf(
      { host, startedAt: date.toISOString(), startedBy, from, status: "running" },
      (cur) => !(cur?.status === "running" && date.getTime() - Date.parse(cur.startedAt) < STALE_MS),
    );
    if (wrote) this.tokens.set(host, ++this.counter);
    return wrote;
  }

  async finish(host: string, report: UpdateReport | { status: "failed"; error: string }): Promise<void> {
    const warning = warningOf(report);
    if (report.status === "failed")
      return this.settle(host, { status: "failed", error: report.error ?? "update failed", ...warning });
    if (report.status === "up-to-date") return this.settle(host, { status: "up-to-date", ...toOf(report), ...warning });
    if (report.status === "clients-only") return this.settle(host, { status: "updated", ...toOf(report), ...warning });
    if (host === "local") return this.keepHubWarning(host, warning);
    void this.waitForNode({ host, report, token: this.tokens.get(host) ?? 0, warning }).catch(
      logWriteFailure(`update wait for ${host} failed`),
    );
    return undefined;
  }

  private current(host: string): UpdateEntry | undefined {
    return this.options.record.list().find((updateEntry) => updateEntry.host === host);
  }

  private settle(host: string, patch: Patch, token?: number): Promise<void> {
    const base: UpdateEntry = this.current(host) ?? {
      host,
      startedAt: this.now().toISOString(),
      startedBy: "unknown",
      from: this.options.hubVersion,
      status: "running",
    };
    const next = { ...base, ...patch, finishedAt: this.now().toISOString() };
    if (token === undefined) return this.options.record.set(next).then(() => {});
    return this.options.record
      .setIf(next, (cur) => this.tokens.get(host) === token && cur?.status === "running")
      .then(() => {});
  }

  /** The hub restarts: keep the warning on the running entry, `reconcileHub` settles it in the next process. */
  private async keepHubWarning(host: string, warning: Partial<UpdateEntry>): Promise<void> {
    const token = this.tokens.get(host);
    if (warning.warning === undefined || token === undefined) return;
    const cur = this.current(host);
    if (cur?.status !== "running") return;
    await this.options.record.setIf(
      { ...cur, ...warning },
      (latest) => this.tokens.get(host) === token && latest?.status === "running",
    );
  }

  /** A presence event that says that the node is online with the new version settles the wait. */
  private settleOnPresence(run: NodeWaitRun, wait: Wait): (() => void) | undefined {
    return this.options.bus?.subscribe("host.presence", (presence) => {
      const arrived =
        presence.host === run.host &&
        presence.status === "online" &&
        this.tokens.get(run.host) === run.token &&
        same(presence.version, run.report.to);
      if (wait.finished() || !arrived) return;
      wait.end();
      void this.settle(run.host, { status: "updated", to: run.report.to, ...run.warning }, run.token).catch(
        logWriteFailure(`update of ${run.host} could not be written`),
      );
    });
  }

  private async waitForNode(run: NodeWaitRun): Promise<void> {
    const { signal } = this.options;
    if (signal?.aborted) return;
    const wait = newWait();
    const offPresence = this.settleOnPresence(run, wait);

    // The hub stops: the wait ends at once, and the checks after each await return without a probe or a write.
    const onStop = () => {
      wait.end();
    };

    signal?.addEventListener("abort", onStop, { once: true });

    try {
      await this.pollUntilSettled(run, wait);
    } finally {
      wait.end();
      offPresence?.();
      signal?.removeEventListener("abort", onStop);
    }
  }

  /** Asks the node for its version until it has the new one, or until the wait is over. */
  private async pollUntilSettled(run: NodeWaitRun, wait: Wait): Promise<void> {
    const { host, report, token, warning } = run;
    const stopped = () => wait.finished() || this.tokens.get(host) !== token;
    const started = this.now().getTime();
    let last: string | undefined;

    for (;;) {
      await Promise.race([this.sleep(this.intervalMs), wait.ended]);
      if (stopped()) return;
      last = await this.options.probe(host).catch(() => undefined);
      if (stopped()) return;

      if (same(last, report.to)) {
        await this.settle(host, { status: "updated", to: report.to, ...warning }, token);
        return;
      }

      if (this.now().getTime() - started >= this.waitMs) break;
    }

    await this.settleAfterTimeout(run, last);
  }

  /** The node never showed the new version. It is back on the old one (rolled back), or it did not answer (unknown). */
  private async settleAfterTimeout(run: NodeWaitRun, last: string | undefined): Promise<void> {
    const { host, report, token, warning } = run;
    const old = this.current(host)?.from;
    const rolledBack = same(last, old) || same(last, report.from);
    const patch: Patch = rolledBack
      ? { status: "rolled back", ...warning }
      : { status: "unknown", error: UNKNOWN_REASON, ...warning };
    await this.settle(host, patch, token);
  }
}
