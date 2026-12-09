import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 1024 * 1024;

export interface CommittedStateOptions<State> {
  /** The JSON file. Without it the state lives in memory only. */
  file?: string;
  /** The `version` field of the file. A file with another version is an empty state. */
  version: number;
  /** What the file holds, for the error of a file that would be too big: "target file", "key file". */
  what: string;
  empty: () => State;
  /** The state of a file object of the right version. It may return `empty()` for an object that is not valid. */
  parse: (parsed: Record<string, unknown>) => State;
  /** A copy that a change can edit without touching the committed state. */
  copy: (state: State) => State;
  /** The fields of the file, after `version`. */
  fields: (state: State) => Record<string, unknown>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The state of an SSH store (TargetStore, SshKeyStore) and its small JSON file (mode 600, folder mode 700). A file that
 * is missing, too big or not valid is an empty state. A change works on a copy, writes it through a temporary file and
 * a rename, and only then commits it: a failed write is an error and leaves the state as it was, and a committed
 * state is never changed in place. The queue makes each change see the one before it.
 */
export class CommittedState<State> {
  private state: State;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: CommittedStateOptions<State>) {
    this.state = this.readFile();
  }

  /** The committed state. A caller reads it and never changes it. */
  current(): State {
    return this.state;
  }

  /** Changes a copy of the state, writes it, and only then keeps it. A throw of `change` changes nothing. */
  mutate<T>(change: (draft: State) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const draft = this.options.copy(this.state);
      const result = change(draft);
      await this.write(draft);
      this.state = draft;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private readFile(): State {
    const { file, empty } = this.options;
    if (!file) return empty();

    try {
      return this.parse(readFileSync(file, "utf8"));
    } catch {
      // missing or not valid: start empty
      return empty();
    }
  }

  private parse(text: string): State {
    if (text.length > MAX_BYTES) return this.options.empty();
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.version !== this.options.version) return this.options.empty();
    return this.options.parse(parsed);
  }

  private async write(state: State): Promise<void> {
    const file = this.options.file;
    if (!file) return;
    const text = JSON.stringify({ version: this.options.version, ...this.options.fields(state) });
    if (text.length > MAX_BYTES) throw new Error(`the ${this.options.what} would be too big`);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, file);
  }
}
