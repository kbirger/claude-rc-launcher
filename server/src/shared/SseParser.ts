/** Most bytes one unfinished line or one unfinished event may hold. More is a protocol error. */
export const MAX_SSE_BYTES = 1024 * 1024;

/** The stream broke a rule of the format (a size cap). A network error is not one. */
export class SseProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SseProtocolError";
  }
}

export interface SseEvent {
  event: string;
  data: string;
}

const isLineEnd = (char: string): boolean => char === "\n" || char === "\r";

/**
 * The index after the line end at `index`, or `undefined` when a lone `\r` is the last character: it may be the first
 * half of `\r\n`, so the caller waits for the next chunk.
 */
function afterLineEnd(buf: string, index: number): number | undefined {
  if (buf[index] === "\n") return index + 1;
  if (index + 1 >= buf.length) return undefined;
  return buf[index + 1] === "\n" ? index + 2 : index + 1;
}

/**
 * The state of one Server-Sent Events stream. `feed` takes the next piece of text and gives the events that it
 * completes. Skips comment lines, joins `data:` lines with `\n`, and accepts `\n`, `\r\n` and `\r` line ends. The
 * default event name is `message`.
 */
export class SseParser {
  private buf = "";
  /** Where the next scan starts: the text before it holds no line end. */
  private scan = 0;
  private event = "";
  private data: string[] = [];
  private sawData = false;
  private dataLen = 0;

  /** Gives each event as soon as its blank line is read, so an error later in the text does not hide an earlier event. */
  *feed(text: string): Generator<SseEvent> {
    this.buf += text;
    const { buf } = this;
    let start = 0;
    let entry = this.scan;

    for (; entry < buf.length; entry++) {
      if (!isLineEnd(buf[entry])) continue;
      const end = afterLineEnd(buf, entry);
      if (end === undefined) break;
      const ev = this.field(buf.slice(start, entry));
      start = end;
      entry = end - 1;
      if (ev) yield ev;
    }

    this.buf = buf.slice(start);
    this.scan = entry - start;
    if (this.buf.length > MAX_SSE_BYTES) throw new SseProtocolError("SSE line too large");
  }

  /** The event that the blank line completes, and a fresh start for the next one. `null` when it had no data. */
  private take(): SseEvent | null {
    const out = this.sawData ? { event: this.event || "message", data: this.data.join("\n") } : null;
    this.event = "";
    this.data = [];
    this.sawData = false;
    this.dataLen = 0;
    return out;
  }

  private field(line: string): SseEvent | null {
    if (line === "") return this.take();
    if (line.startsWith(":")) return null;
    const position = line.indexOf(":");
    const name = position < 0 ? line : line.slice(0, position);
    let value = position < 0 ? "" : line.slice(position + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.apply(name, value);
    return null;
  }

  private apply(name: string, value: string): void {
    if (name === "event") this.event = value;
    else if (name === "data") this.addData(value);
  }

  private addData(value: string): void {
    this.dataLen += value.length + 1;
    if (this.dataLen > MAX_SSE_BYTES) throw new SseProtocolError("SSE event too large");
    this.data.push(value);
    this.sawData = true;
  }
}
