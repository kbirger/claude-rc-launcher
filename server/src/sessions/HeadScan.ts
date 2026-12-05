import { dig, parse } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

/** After the first record with a cwd, at most this many more records are read to find a `/clear` command. */
const CLEAR_LOOKAHEAD = 30;

/**
 * What the head of a transcript says: the first record with a cwd, and the time (epoch ms) of the record that holds the
 * `/clear` command that started the transcript, when there is one.
 */
export interface Head {
  first: Record<string, unknown>;
  clearedAt?: number;
}

/** The text of a message content: the string itself, else the text of its first block, else "". */
function leadingText(content: unknown): string {
  if (typeof content === "string") return content;
  const firstText: unknown = Array.isArray(content) ? dig(content[0], "text") : undefined;
  return typeof firstText === "string" ? firstText : "";
}

/** The time (epoch ms) of a record that holds the `/clear` command that started this transcript. */
function clearTime(record: Record<string, unknown>): number | undefined {
  if (record.type !== "user" || typeof record.timestamp !== "string") return undefined;
  const text = leadingText(dig(record, "message", "content"));
  if (!text.trimStart().startsWith("<command-name>/clear</command-name>")) return undefined;
  const time = Date.parse(record.timestamp);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * Reads the start of a transcript, one line at a time, up to the first record that has a cwd. The /clear command is
 * written a few records after it (or before it), so the read goes on until the command is found or the look-ahead ends.
 */
export class HeadScan {
  private first?: Record<string, unknown>;
  private clearedAt?: number;
  private lookedAhead = 0;

  /**
   * The head of a transcript, or undefined when no record has a cwd. A read that fails after the first record keeps
   * the session: it was found, only the `/clear` look-ahead failed.
   */
  static async read(fs: TranscriptFs, file: string): Promise<Head | undefined> {
    const reader = new HeadScan();

    try {
      for await (const line of fs.lines(file)) {
        if (reader.take(line)) break;
      }
    } catch {
      // keep what was found
    }

    return reader.result();
  }

  /** Takes one line. True when the head is complete and the rest of the file need not be read. */
  private take(line: string): boolean {
    const record = parse(line);

    if (record) this.collect(record);

    return this.first !== undefined && (this.clearedAt !== undefined || ++this.lookedAhead > CLEAR_LOOKAHEAD);
  }

  private collect(record: Record<string, unknown>): void {
    if (!this.first && typeof record.cwd === "string" && record.cwd.length > 0) this.first = record;
    this.clearedAt ??= clearTime(record);
  }

  private result(): Head | undefined {
    if (!this.first) return undefined;
    return { first: this.first, ...(this.clearedAt === undefined ? {} : { clearedAt: this.clearedAt }) };
  }
}
