import type { UpdateLog } from "../updates";
import { cutLine, MAX_AT } from "../updates";
import { isStr } from "./eventPayloads";

const MAX_SEEN = 200;

/**
 * Copies the output lines of one node into the update log. After a reconnect the node replays its lines. The mirror
 * remembers the last 200 lines that it stored and skips the ones that come again. It also clears the lines of a host
 * when a new update starts.
 */
export class NodeLogMirror {
  /** Keys of the node lines that the log already holds, oldest first. */
  private seen: string[] = [];
  /** How many times each remembered line may still be replayed in this connection. */
  private pending = new Map<string, number>();
  /** The start time of the update that the lines belong to: undefined = none seen, null = a live update of unknown start. */
  private lastStarted: string | null | undefined;

  constructor(
    private readonly host: string,
    private readonly log: UpdateLog,
  ) {}

  /** A new connection has not replayed anything yet. */
  startConnection(): void {
    this.pending = new Map();
  }

  /** A snapshot starts the replay: each remembered line may come once more. */
  onSnapshot(updateStartedAt: string | undefined): void {
    if (updateStartedAt !== undefined) this.followUpdate(updateStartedAt);
    this.pending = new Map();
    for (const item of this.seen) this.pending.set(item, (this.pending.get(item) ?? 0) + 1);
  }

  /** A live `downloading` step starts a new update: the old lines go. */
  onDownloading(): void {
    this.log.clear(this.host);
    this.seen = [];
    this.pending = new Map();
    this.lastStarted = null;
  }

  onLine(line: string, at: unknown): void {
    // The key holds the node's own time (cut) and the cut line, so a replay matches whatever the stored time is.
    const key = `${isStr(at) ? at.slice(0, MAX_AT) : ""}\u0000${cutLine(line)}`;
    const count = this.pending.get(key) ?? 0;

    if (count > 0) {
      this.pending.set(key, count - 1); // the node replays a line that the hub already holds
      return;
    }

    this.remember(key);
    this.log.add(this.host, line, isStr(at) ? at : undefined);
  }

  private followUpdate(startedAt: string): void {
    if (isStr(this.lastStarted) && this.lastStarted !== startedAt) {
      this.log.clear(this.host); // the hub missed the start of this update
      this.seen = [];
    }

    this.lastStarted = startedAt;
  }

  private remember(key: string): void {
    this.seen.push(key);
    if (this.seen.length > MAX_SEEN) this.seen.shift();
  }
}
