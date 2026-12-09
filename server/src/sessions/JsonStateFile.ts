import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isRecord } from "./transcript";

const MAX_BYTES = 1024 * 1024;

/**
 * A small JSON object in the node's state folder, for a store that also works in memory alone (NameMemory,
 * SessionChains). A file that is missing, too big or not a JSON object reads as nothing. A write goes through a
 * temporary file and a rename, the writes run one after the other, and a failed write is ignored: the store keeps
 * working in memory. Without `file` nothing is read or written.
 */
export class JsonStateFile {
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  /** The object in the file, or undefined when there is none to read. */
  async read(): Promise<Record<string, unknown> | undefined> {
    if (!this.file) return undefined;

    try {
      const text = await readFile(this.file, "utf8");
      if (text.length > MAX_BYTES) return undefined;
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      // missing or not valid: start empty
      return undefined;
    }
  }

  /** Writes `value` as JSON after the writes before it. The text is made now, so a later change does not leak in. */
  write(value: unknown): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    const text = JSON.stringify(value);
    this.writing = this.writing.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await writeFile(tmp, text, { mode: 0o600 });
        await rename(tmp, file);
      } catch {
        // The store still works in memory.
      }
    });
    return this.writing;
  }
}
