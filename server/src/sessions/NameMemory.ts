import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isObject } from "../shared/requests";
import { NAME_RANK, tidy } from "./names";
import type { NameInfo, NameSource } from "./names";
import { SESSION_ID } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

// Name memory. A Remote Control session has no title record in its transcript, so after `/compact` the launcher can
// only name it from the first prompt that is left. This store keeps the best name the launcher ever learned for each
// session, so that the name survives. A better source is never replaced by a worse one (see NAME_RANK in names.ts).
// A first-prompt name is never replaced by a later first prompt: the first one is the real one.
// The store is a small JSON file in the node's state folder. A file that is missing, too big or not valid is empty.
// Cleanup: at most 1000 names, each cut to 200 characters, the oldest `seen` dropped first, `seen` refreshed when the
// session is listed, and a name whose transcript file is gone is deleted (at startup and at most once a day).
// There is no expiry by time alone: a session that is resumed after two months must keep its name.

const MAX_NAMES = 1000;
const MAX_NAME_LEN = 200;
const MAX_FILE_LEN = 1024;
const MAX_BYTES = 1024 * 1024;
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** A `seen` that is newer than this is not written again, so that a list call does not write the file each time. */
const SEEN_GRANULARITY_MS = 60 * 60 * 1000;
const SWEEP_PARALLEL = 16;

interface Entry {
  name: string;
  source: NameSource;
  seen: number;
  file?: string;
}
type Data = Map<string, Entry>;

function missing(error: unknown): boolean {
  const errorLike = error as { code?: unknown; message?: unknown } | null;
  return (
    errorLike?.code === "ENOENT" || (typeof errorLike?.message === "string" && errorLike.message.includes("ENOENT"))
  );
}

/** The sources that are remembered: every one except `default`, which Claude Code makes up. */
const REMEMBERED_SOURCES = new Set<string>(
  Object.entries(NAME_RANK)
    .filter(([, rank]) => rank > 0)
    .map(([source]) => source),
);

function isRememberedSource(value: unknown): value is NameSource {
  return typeof value === "string" && REMEMBERED_SOURCES.has(value);
}

/** A transcript file name from the file or from a caller, only when it is a string of at most 1024 characters. */
function fileNameOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_FILE_LEN ? value : undefined;
}

/** The name of a stored item, tidied and cut, or undefined for a value that is not a string. */
function storedName(value: unknown): string | undefined {
  return typeof value === "string" ? tidy(value)?.slice(0, MAX_NAME_LEN) : undefined;
}

function isSeenTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when the chosen name is one to remember, for a valid session id. */
function isWorthRemembering(id: string, chosen: NameInfo | undefined): chosen is NameInfo {
  return chosen !== undefined && NAME_RANK[chosen.source] > 0 && SESSION_ID.test(id);
}

/** The file name to remember. An empty file name counts as none, as it did before: the old one stays. */
function fileToKeep(file: string | undefined, old: Entry | undefined): string | undefined {
  return (file ? fileNameOf(file) : undefined) ?? old?.file;
}

/** The entry of one item of the file, or undefined when the id or the item is not valid. */
function entryOf(id: string, raw: unknown): Entry | undefined {
  if (!SESSION_ID.test(id) || !isObject(raw)) return undefined;
  const name = storedName(raw.name);
  const { source, seen } = raw;
  if (!name || !isRememberedSource(source) || !isSeenTime(seen)) return undefined;
  const file = fileNameOf(raw.file);
  return { name, source, seen, ...(file ? { file } : {}) };
}

/** What the launcher reads now, with a tidy name cut to the length that is kept. Undefined when there is no name. */
function candidateOf(candidate: NameInfo | undefined): NameInfo | undefined {
  const name = candidate ? tidy(candidate.name) : undefined;
  return candidate && name ? { name: name.slice(0, MAX_NAME_LEN), source: candidate.source } : undefined;
}

/**
 * The better of the remembered name and the candidate. A better source wins. At equal trust the candidate wins, except
 * for a first prompt: the first one is the real one.
 */
function choose(best: Entry | undefined, candidate: NameInfo | undefined): NameInfo | undefined {
  if (!candidate || !best) return candidate ?? best;
  const better =
    NAME_RANK[candidate.source] > NAME_RANK[best.source] ||
    (NAME_RANK[candidate.source] === NAME_RANK[best.source] && candidate.source !== "prompt");
  return better ? candidate : best;
}

/** True when the remembered entry already has this name, this source and this transcript file. */
function isSameEntry(old: Entry, chosen: NameInfo, file: string | undefined): boolean {
  return old.name === chosen.name && old.source === chosen.source && old.file === file;
}

/** What `resolve` is asked: the session, its chain and what the launcher reads now. */
interface ResolveOptions {
  id: string;
  chain: readonly string[];
  candidate?: NameInfo;
  file?: string;
}

export class NameMemory {
  private data: Data = new Map();
  private loaded?: Promise<void>;
  private sweeping?: Promise<void>;
  private lastSweep = 0;
  private writing: Promise<void> = Promise.resolve();

  /** Without `file` the store lives in memory only. `now` is for tests. */
  constructor(
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {}

  private load(): Promise<void> {
    this.loaded ??= this.loadFile();
    return this.loaded;
  }

  /** Reads the file once. A file that is missing, too big or not valid is empty. */
  private async loadFile(): Promise<void> {
    if (!this.file) return;

    try {
      const text = await readFile(this.file, "utf8");
      if (text.length > MAX_BYTES) return;
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) this.take(parsed);
    } catch {
      // missing or not valid: start empty
    }
  }

  private take(parsed: Record<string, unknown>): void {
    for (const [id, raw] of Object.entries(parsed)) {
      const entry = entryOf(id, raw);
      if (entry) this.data.set(id, entry);
    }
  }

  /**
   * The name to show for the session `id`, whose chain (a `/clear` chain, `id` included) is `chain`. `candidate` is what
   * the launcher reads now. The best of the candidate and the remembered names is returned, and it is remembered for `id`.
   * `file` is the transcript of `id`: when it is gone, the name is deleted by the sweep.
   */
  async resolve(options: ResolveOptions): Promise<NameInfo | undefined> {
    await this.load();
    await this.sweepIfDue();
    const now = this.now();
    const chosen = choose(this.bestOf(options.chain), candidateOf(options.candidate));
    // Both run, whatever the first one says: the seen time of the chain is renewed and the name is remembered.
    const renewed = this.renewSeen(options, now);
    const remembered = this.remember(options, chosen, now);
    if (renewed || remembered) await this.save();
    return chosen;
  }

  /** The best remembered name of the chain. At equal trust the earlier member wins: the chain is named from its start. */
  private bestOf(chain: readonly string[]): Entry | undefined {
    let best: Entry | undefined;

    for (const chainId of chain) {
      const entry = this.data.get(chainId);
      if (entry && (!best || NAME_RANK[entry.source] > NAME_RANK[best.source])) best = entry;
    }

    return best;
  }

  /**
   * The session and its chain are seen again. The time moves in memory at every call, and it is written only when the
   * entry was idle for an hour. True when the file must be written.
   */
  private renewSeen(options: ResolveOptions, now: number): boolean {
    const ids = new Set([options.id, ...options.chain].filter((id) => SESSION_ID.test(id)));
    let stale = false;

    for (const id of ids) {
      const entry = this.data.get(id);
      if (!entry) continue;
      const idle = now - entry.seen >= SEEN_GRANULARITY_MS;
      entry.seen = idle ? now : Math.max(entry.seen, now);
      stale ||= idle;
    }

    return stale;
  }

  /** Remembers the chosen name for the session when it is new or changed. True when the file must be written. */
  private remember(options: ResolveOptions, chosen: NameInfo | undefined, now: number): boolean {
    if (!isWorthRemembering(options.id, chosen)) return false;
    const old = this.data.get(options.id);
    const file = fileToKeep(options.file, old);
    if (old && isSameEntry(old, chosen, file)) return false;
    // Delete first, so that the entry becomes the newest in the object order.
    this.data.delete(options.id);
    this.data.set(options.id, { name: chosen.name, source: chosen.source, seen: now, ...(file ? { file } : {}) });
    return true;
  }

  /** Delete the names whose transcript is gone, at most once a day. The first call after a start does it. */
  private sweepIfDue(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    if (this.now() - this.lastSweep < SWEEP_EVERY_MS) return Promise.resolve();
    this.lastSweep = this.now();
    this.sweeping = this.exists
      ? this.sweep(this.exists).finally(() => (this.sweeping = undefined))
      : Promise.resolve();
    return this.sweeping;
  }

  private exists?: (file: string) => Promise<boolean>;

  /** Tell the store how to check that a transcript file is there. Without it nothing is swept. */
  useFs(fs: TranscriptFs): void {
    this.exists = async (file) => {
      try {
        await fs.stat(file);
        return true;
      } catch (error) {
        // Only a missing file counts. Any other error (no access, a full disk) keeps the name.
        return !missing(error);
      }
    };
  }

  private async sweep(exists: (file: string) => Promise<boolean>): Promise<void> {
    const todo = [...this.data.entries()].filter(
      (pair): pair is [string, Entry & { file: string }] => pair[1].file !== undefined,
    );
    const gone: string[] = [];
    let next = 0;

    const worker = async () => {
      while (next < todo.length) {
        const [id, entry] = todo[next++];
        if (!(await exists(entry.file))) gone.push(id);
      }
    };

    await Promise.all(Array.from({ length: Math.min(SWEEP_PARALLEL, todo.length) }, worker));
    if (gone.length === 0) return;
    for (const id of gone) this.data.delete(id);
    await this.save();
  }

  private save(): Promise<void> {
    const ids = [...this.data.keys()];

    if (ids.length > MAX_NAMES) {
      // The oldest `seen` go first.
      ids.sort((left, right) => (this.data.get(left)?.seen ?? 0) - (this.data.get(right)?.seen ?? 0));
      for (const id of ids.slice(0, ids.length - MAX_NAMES)) this.data.delete(id);
    }

    const file = this.file;
    if (!file) return Promise.resolve();
    const text = JSON.stringify(Object.fromEntries(this.data));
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
