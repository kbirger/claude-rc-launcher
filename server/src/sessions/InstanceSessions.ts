import { transcriptContinuedIn } from "./names";
import { scan } from "./scan";
import type { Found } from "./scan";
import { Session } from "./Session";
import type { SessionCatalog, SessionSummary } from "./SessionCatalog";
import { SessionFolding } from "./SessionFolding";
import { SessionSummaryBuilder } from "./SessionSummaryBuilder";
import { SESSION_ID } from "./transcript";

export { matchByTime } from "./SessionFolding";
export { liveOf } from "./SessionSummaryBuilder";

/** At most this many transcripts are read for names at once, so that a big folder stays under the open-file limit. */
const NAME_READS = 8;

/** `fn` over `items` with at most `limit` running at once. Results keep the order of `items`. */
export async function mapLimit<Value, Result>(
  items: readonly Value[],
  limit: number,
  fn: (value: Value) => Promise<Result>,
): Promise<Result[]> {
  const out = new Array<Result>(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Newest last write first. */
function newestFirst(left: SessionSummary, right: SessionSummary): number {
  if (left.lastActiveAt < right.lastActiveAt) return 1;
  return left.lastActiveAt > right.lastActiveAt ? -1 : 0;
}

export class InstanceSessions {
  constructor(
    readonly catalog: SessionCatalog,
    readonly path: string,
    readonly home: string,
  ) {}

  /** List the sessions of the folder, newest first. All are listed. Only a running session (`live`) shows whether it uses Remote Control. */
  async list(): Promise<SessionSummary[]> {
    const live = await this.catalog.readLive(this.home).catch(() => undefined);
    const jobs = await this.catalog.readJobs(this.home).catch(() => new Map<string, never>());
    const found = await scan({ home: this.home, path: this.path, fs: this.catalog.fs });
    const moves = await this.movesOf(found);
    const { visible, earlier } = await new SessionFolding(this.catalog.chains).fold(found, live, moves);
    const builder = new SessionSummaryBuilder(this.catalog, { live, jobs });
    const sessions = await mapLimit(visible, NAME_READS, (item) => builder.build(item, earlier.get(item.id)));
    return sessions.sort(newestFirst);
  }

  /** Pairs (older id, newer id) of the sessions that moved to the background. */
  private async movesOf(found: readonly Found[]): Promise<[string, string][]> {
    const { fs, names } = this.catalog;
    const successors = await mapLimit(found, NAME_READS, (item) => transcriptContinuedIn(fs, item, names));
    return successors.flatMap((successor, index) => (successor ? [[found[index].id, successor]] : []));
  }

  /**
   * When the first session of the chain of `id` started. `/clear` joins sessions into a chain, and the chain started with
   * the first of them. The epoch when no session of the chain has a start time.
   */
  async chainStartedAt(id: string): Promise<string> {
    const members = await this.catalog.chains.chainOf(id);
    const starts = await Promise.all(members.map(async (member) => (await this.find(member))?.startedAt));
    return starts.filter((start): start is string => typeof start === "string").sort()[0] ?? new Date(0).toISOString();
  }

  /**
   * The session with this id, or undefined for a bad id or no transcript.
   * Its root is lexical only: the caller must check the real place of `root` before it reads files there.
   */
  async find(id: string): Promise<Session | undefined> {
    if (!SESSION_ID.test(id)) return undefined;
    const found = await scan({ home: this.home, path: this.path, fs: this.catalog.fs, only: id });
    return found[0] ? new Session(this, found[0]) : undefined;
  }
}
