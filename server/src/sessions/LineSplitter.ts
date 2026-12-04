const NEWLINE = 0x0a;

/**
 * Cuts a stream of chunks into lines. A line over `maxLine` bytes is dropped without being kept in memory: its bytes
 * are counted and thrown away until the next newline. An empty line is a line. A final line with no newline is a line
 * (`end`), and a final newline gives no extra empty line.
 */
export class LineSplitter {
  private parts: Buffer[] = [];
  private size = 0;
  private skipping = false;

  constructor(private readonly maxLine: number) {}

  /** The lines that this chunk completes. The rest of the chunk waits for the next one. */
  *push(chunk: Buffer): Generator<string> {
    let start = 0;

    while (start <= chunk.length) {
      const newline = chunk.indexOf(NEWLINE, start);
      this.take(chunk.subarray(start, newline === -1 ? chunk.length : newline));
      if (newline === -1) return;
      const line = this.finish();
      if (line !== undefined) yield line;
      start = newline + 1;
    }
  }

  /** The final line when the stream ended without a newline, or undefined. */
  end(): string | undefined {
    return !this.skipping && this.size > 0 ? Buffer.concat(this.parts).toString("utf8") : undefined;
  }

  /** Adds the bytes of one piece of the current line. A line that grows past the limit is skipped from now on. */
  private take(piece: Buffer): void {
    if (this.skipping) return;
    this.size += piece.length;

    if (this.size > this.maxLine) {
      this.skipping = true;
      this.parts = [];
    } else if (piece.length > 0) {
      this.parts.push(piece);
    }
  }

  /** Ends the current line. It is undefined for a line that was skipped. */
  private finish(): string | undefined {
    const line = this.skipping ? undefined : Buffer.concat(this.parts).toString("utf8");
    this.parts = [];
    this.size = 0;
    this.skipping = false;
    return line;
  }
}
