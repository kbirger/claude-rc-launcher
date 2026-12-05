import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { claudeUrlOf } from "./claudeurl";
import { isRecord, SESSION_ID } from "./transcript";

// Session chains. `/clear` starts a new transcript with a new session id, but the process keeps its Remote Control
// connection (`bridgeSessionId`). The transcripts do not name their predecessor, so this store remembers, for each
// bridge id, the session ids that a running-session file showed with it, oldest first. Sessions that share a bridge id
// are one chain. The match is exact: it only starts when the launcher first sees the pair, and it never guesses.
// The store is a small JSON file in the node's state folder. A file that is missing, too big or not valid is empty.

const MAX_BRIDGES = 1000;
const MAX_IDS = 100;
const MAX_BYTES = 1024 * 1024;
const MAX_BRIDGE_LEN = 256;

type Data = Map<string, string[]>;

/** The session ids of one entry of the file: the valid ones, the last 100. None for a bridge key that is too long or a value that is not a list. */
function validIds(bridge: string, ids: unknown): string[] {
  if (bridge.length > MAX_BRIDGE_LEN || !Array.isArray(ids)) return [];
  const values: unknown[] = ids;
  return values.filter((item): item is string => typeof item === "string" && SESSION_ID.test(item)).slice(-MAX_IDS);
}

export class SessionChains {
  private data: Data = new Map();
  /** Session id to bridge id, built from `data` when `bridgeOf` needs it. Every change of `data` drops it. */
  private bridges?: Map<string, string>;
  private loaded?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();

  /** Without `file` the store lives in memory only. */
  constructor(private readonly file?: string) {}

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
      if (isRecord(parsed)) this.take(parsed);
    } catch {
      // missing or not valid: start empty
    }
  }

  private take(parsed: Record<string, unknown>): void {
    for (const [bridge, ids] of Object.entries(parsed)) {
      const good = validIds(bridge, ids);
      if (good.length) this.data.set(bridge, good);
    }
  }

  /** Adds the id to the chain of the bridge. True when the data changed. */
  private add(bridge: string, id: string): boolean {
    const ids = this.data.get(bridge);

    if (!ids) {
      this.data.set(bridge, [id]);
      return true;
    }

    if (ids.includes(id)) return false;
    ids.push(id);
    if (ids.length > MAX_IDS) ids.shift();
    return true;
  }

  private dropOldestBridges(): void {
    const keys = [...this.data.keys()];
    // Object keys keep insertion order, so the first keys are the oldest bridges.
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_BRIDGES))) this.data.delete(key);
  }

  /** Remember the pairs (bridge id, session id) of the running sessions. A known pair changes nothing. */
  async observe(pairs: Iterable<readonly [string, string]>): Promise<void> {
    await this.load();
    let changed = false;

    for (const [bridge, id] of pairs) {
      if (bridge.length === 0 || bridge.length > MAX_BRIDGE_LEN || !SESSION_ID.test(id)) continue;
      if (this.add(bridge, id)) changed = true;
    }

    if (!changed) return;
    this.bridges = undefined;
    this.dropOldestBridges();
    await this.save();
  }

  /** Remember that `successor` came from `predecessor` with no bridge id to show it (a match by time, or a process link). */
  async link(predecessor: string, successor: string): Promise<void> {
    if (predecessor === successor || !SESSION_ID.test(predecessor) || !SESSION_ID.test(successor)) return;
    await this.observe([
      [`link:${successor}`, predecessor],
      [`link:${successor}`, successor],
    ]);
  }

  /**
   * The session ids of the chain of `id`: every id that is joined to it, directly or through others, `id` included.
   * Just `[id]` when it is in no chain. The order is the order of the store (first sight): callers sort by time if they need to.
   */
  async chainOf(id: string): Promise<string[]> {
    await this.load();
    const chain = new Set([id]);
    while (this.joinTouching(chain));

    // In the order of the store, so that a chain from one bridge id keeps its order. `id` alone stays alone.
    const ordered = [...new Set([...this.data.values()].flat())].filter((item) => chain.has(item));
    return ordered.length ? ordered : [id];
  }

  /** Adds every id of each bridge that holds an id of the chain. True when the chain grew. */
  private joinTouching(chain: Set<string>): boolean {
    let grew = false;

    for (const ids of this.data.values()) {
      if (!ids.some((item) => chain.has(item))) continue;

      for (const item of ids) {
        if (chain.has(item)) continue;
        chain.add(item);
        grew = true;
      }
    }

    return grew;
  }

  /**
   * The bridge id that the store holds for session `id`, or undefined. Only a bridge id that names a claude.ai session
   * counts (claudeurl.ts), so the `link:` keys of `link` and a bad id are left out. When several bridges hold the id,
   * the one that the store added last wins (the newest pair). The store is read once per change, not once per call.
   */
  async bridgeOf(id: string): Promise<string | undefined> {
    await this.load();

    if (!this.bridges) {
      this.bridges = new Map();

      for (const [bridge, ids] of this.data) {
        if (claudeUrlOf(bridge) === undefined) continue;
        for (const item of ids) this.bridges.set(item, bridge);
      }
    }

    return this.bridges.get(id);
  }

  private save(): Promise<void> {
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
