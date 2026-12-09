import type { HubBus } from "../hosts";
import type { LogLine } from "#contracts/hubEvents";

const MAX_LINE = 500;
export const MAX_AT = 40;

/** The cut that every stored or compared output line gets. */
export function cutLine(line: string): string {
  return line.length > MAX_LINE ? line.slice(0, MAX_LINE - 3) + "..." : line;
}

/** The time of a line: the node's `at` when it is a short, readable time, else `fallback`. */
export function cleanAt(at: unknown, fallback: string): string {
  return typeof at === "string" && at.length <= MAX_AT && !Number.isNaN(Date.parse(at)) ? at : fallback;
}

export type { LogLine } from "#contracts/hubEvents";

/** The last lines of output of the node updates, for each host, in memory only. */
export class UpdateLog {
  private readonly maxLines: number;
  private readonly now: () => Date;
  private readonly lines = new Map<string, LogLine[]>();
  private readonly bus: Pick<HubBus, "publish"> | undefined;

  /** `bus` gets `update.log` for each line. Without it, the lines are only kept. */
  constructor(options: { maxLines?: number; now?: () => Date; bus?: Pick<HubBus, "publish"> } = {}) {
    this.maxLines = options.maxLines ?? 200;
    this.now = options.now ?? (() => new Date());
    this.bus = options.bus;
  }

  add(host: string, line: string, at?: string): void {
    at = cleanAt(at, this.now().toISOString());
    line = cutLine(line);
    const list = this.lines.get(host) ?? [];
    list.push({ line, at });
    if (list.length > this.maxLines) list.splice(0, list.length - this.maxLines);
    this.lines.set(host, list);

    this.bus?.publish("update.log", { host, line, at });
  }

  clear(host: string): void {
    this.lines.delete(host);
  }

  get(host: string): LogLine[] {
    return (this.lines.get(host) ?? []).map((logLine) => ({ ...logLine }));
  }

  all(): Record<string, LogLine[]> {
    return Object.fromEntries(
      [...this.lines].map(([item, logLines]) => [item, logLines.map((logLine) => ({ ...logLine }))]),
    );
  }
}
