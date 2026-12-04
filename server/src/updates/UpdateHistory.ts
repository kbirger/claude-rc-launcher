import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../shared/atomicwrite";
import { HostPlatform } from "../shared/HostPlatform";
import { isObject } from "../shared/requests";
import { cutLine } from "./UpdateLog";
import type { LogLine } from "./UpdateLog";
import type { UpdateEntry } from "./UpdateRecord";

export interface HistoryItem {
  entry: UpdateEntry;
  lines: LogLine[];
}

const FILE = "update-history.json";
export const MAX_ITEMS = 20;
export const MAX_LINES = 200;
const MAX_FIELD = 500;

const isStr = (value: unknown): value is string => typeof value === "string";

type StoredEntry = Record<string, unknown> & {
  host: string;
  startedAt: string;
  startedBy: string;
  from: string;
  status: string;
};

/** An entry with the five texts that every entry has. An entry that still runs is not history. */
const isStoredEntry = (value: unknown): value is StoredEntry =>
  isObject(value) &&
  isStr(value.host) &&
  isStr(value.startedAt) &&
  isStr(value.startedBy) &&
  isStr(value.from) &&
  isStr(value.status) &&
  value.status !== "running";

function cleanEntry(value: unknown): UpdateEntry | undefined {
  if (!isStoredEntry(value)) return undefined;
  const cut = (field: unknown) => (isStr(field) ? field.slice(0, MAX_FIELD) : undefined);
  const out: UpdateEntry = {
    host: value.host.slice(0, MAX_FIELD),
    startedAt: value.startedAt.slice(0, 64),
    startedBy: value.startedBy.slice(0, MAX_FIELD),
    from: value.from.slice(0, 64),
    status: value.status as UpdateEntry["status"],
  };
  if (isStr(value.finishedAt)) out.finishedAt = value.finishedAt.slice(0, 64);
  if (isStr(value.to)) out.to = value.to.slice(0, 64);
  const err = cut(value.error);
  if (err !== undefined) out.error = err;
  return out;
}

function cleanLines(value: unknown): LogLine[] {
  if (!Array.isArray(value)) return [];
  const candidates: unknown[] = value;
  const lines: LogLine[] = [];

  for (const candidate of candidates)
    if (isObject(candidate) && isStr(candidate.line) && isStr(candidate.at))
      lines.push({ line: cutLine(candidate.line), at: candidate.at.slice(0, 40) });

  return lines.slice(-MAX_LINES);
}

/**
 * The last 20 finished updates of each host with their output lines, kept in `<stateDir>/update-history.json`.
 * The hub owns the file and writes it atomically. A missing or corrupt file loads as empty.
 */
export class UpdateHistory {
  private chain: Promise<unknown> = Promise.resolve();
  private constructor(
    private items: HistoryItem[],
    private dir: string,
  ) {}

  static async load(options: { stateDir: string }): Promise<UpdateHistory> {
    const file = path.join(options.stateDir, FILE);
    let items: HistoryItem[] = [];

    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));

      if (isObject(parsed) && Array.isArray(parsed.items)) {
        const rawItems: unknown[] = parsed.items;
        items = rawItems.flatMap((raw) => {
          const updateEntry = isObject(raw) ? cleanEntry(raw.entry) : undefined;
          return isObject(raw) && updateEntry ? [{ entry: updateEntry, lines: cleanLines(raw.lines) }] : [];
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError))
        throw new Error(`cannot read ${file}: ${(error as Error).message}`);
    }

    return new UpdateHistory(items, options.stateDir);
  }

  /** Newest first, for each host. */
  list(): Record<string, HistoryItem[]> {
    const out: Record<string, HistoryItem[]> = {};
    for (const item of [...this.items].reverse())
      (out[item.entry.host] ??= []).push({
        entry: { ...item.entry },
        lines: item.lines.map((logLine) => ({ ...logLine })),
      });
    return out;
  }

  /** Adds a finished update. The same host and start time replace the item. A running entry is ignored. */
  add(entry: UpdateEntry, lines: LogLine[]): Promise<void> {
    const clean = cleanEntry(entry);
    if (!clean) return Promise.resolve();
    const item = { entry: clean, lines: cleanLines(lines) };
    const run = this.chain.then(() => this.apply(item));
    this.chain = run.catch(() => {});
    return run;
  }

  private async apply(item: HistoryItem): Promise<void> {
    const host = item.entry.host;
    const same = (historyItem: HistoryItem) =>
      historyItem.entry.host === host && historyItem.entry.startedAt === item.entry.startedAt;
    const old = this.items.find(same);
    // A later settle of the same update (for example a hub restart) keeps the lines that an earlier write held.
    if (old && item.lines.length === 0) item.lines = old.lines;
    let next = [...this.items.filter((historyItem) => !same(historyItem)), item];
    const mine = next.filter((historyItem) => historyItem.entry.host === host);

    if (mine.length > MAX_ITEMS) {
      const drop = new Set(mine.slice(0, mine.length - MAX_ITEMS));
      next = next.filter((historyItem) => !drop.has(historyItem));
    }

    await HostPlatform.current().makePrivateDir(this.dir);
    await writeAtomic(path.join(this.dir, FILE), JSON.stringify({ items: next }) + "\n", 0o600);
    this.items = next;
  }
}
