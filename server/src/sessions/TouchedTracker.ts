import type { FileCall, Use } from "./FileCallReader";
import { isRecord } from "./transcript";

/** `confirmed`: the tool call has a result without an error, so the file was really written. */
export interface TouchedFile {
  path: string;
  inside: boolean;
  tool: "write" | "edit";
  at: string;
  confirmed: boolean;
}

const PENDING_MAX = 1000;
const TOUCHED_MAX = 10000;

/** Sets `key` last in `map` (newest), and drops the oldest entries over `max`. */
function putNewest<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as Key);
}

/** A result confirms a call only with no `is_error`, or `is_error: false`. */
function failed(block: Record<string, unknown>): boolean {
  return block.is_error !== undefined && block.is_error !== false;
}

/**
 * Pairs the file tool calls of a transcript with their results. See `touchedIn` (touched.ts) for the rules. It
 * fails closed: only a call that is clearly answered without an error is confirmed.
 */
export class TouchedTracker {
  // tool_use id -> the call and its tool name, or null when the id was seen with two different calls (no result may
  // confirm it then).
  private readonly pending = new Map<string, { use: Use; name: string } | null>();
  // Ids whose result was read: a later use with the same id is ignored.
  private readonly answered = new Map<string, true>();
  private readonly confirmed = new Map<string, Use>();
  private readonly tried = new Map<string, Use>();

  /** A `tool_result` block of a `user` record. Any other block is ignored. */
  answer(block: unknown): void {
    if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") return;
    const id = block.tool_use_id;
    if (!this.pending.has(id)) return;
    const use = this.pending.get(id)?.use;
    this.pending.delete(id);
    putNewest(this.answered, id, true, TOUCHED_MAX);
    if (!use || failed(block)) return;
    putNewest(this.confirmed, use.path, use, TOUCHED_MAX);
    this.tried.delete(use.path);
  }

  /** A file tool call of an `assistant` record. */
  call(call: FileCall): void {
    const { id, name, use } = call;
    // The same call again (same id, tool and resolved path): keep the first, ignore the repeat.
    const prior = typeof id === "string" ? this.pending.get(id) : undefined;
    if (prior?.name === name && prior.use.path === use.path) return;
    if (!this.confirmed.has(use.path)) putNewest(this.tried, use.path, use, TOUCHED_MAX);
    if (typeof id !== "string" || this.answered.has(id)) return;
    if (this.pending.has(id)) this.pending.set(id, null);
    else putNewest(this.pending, id, { use, name }, PENDING_MAX);
  }

  /** The confirmed paths first, newest first, then the unconfirmed ones (each path once), newest first. */
  files(): TouchedFile[] {
    const list = (map: Map<string, Use>, confirmed: boolean) =>
      [...map.values()].reverse().map((use): TouchedFile => ({ ...use, confirmed }));
    return [...list(this.confirmed, true), ...list(this.tried, false)];
  }
}
