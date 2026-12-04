import { classifyDenial, textOf } from "./denials";
import type { BlockedCall } from "./denials";
import { putNewest } from "./toolrecords";
import { isRecord } from "./transcript";

const PENDING_MAX = 1000;
const ANSWERED_MAX = 10000;

interface Use {
  at: string;
  tool: string;
  input: Record<string, unknown>;
}

/** The id and the call of a `tool_use` block with a string id and a string name, or undefined for any other block. */
function toolUseOf(block: unknown, timestamp: unknown): { id: string; use: Use } | undefined {
  if (!isRecord(block) || block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string")
    return undefined;
  const use: Use = {
    at: typeof timestamp === "string" ? timestamp : "",
    tool: block.name,
    input: isRecord(block.input) ? block.input : {},
  };
  return { id: block.id, use };
}

/**
 * Pairs the tool calls of a transcript with their results and keeps the calls that were blocked, oldest first, at most
 * `max`. See `blockedIn` (blocked.ts) for the rules. It fails closed: only a call that is clearly answered with a known
 * denial text is listed.
 */
export class BlockedTracker {
  // tool_use id -> the call, or null when the id was seen with two different tool names (no result may list it then).
  private readonly pending = new Map<string, Use | null>();
  // Ids whose result was read: a later use with the same id is ignored.
  private readonly answered = new Map<string, true>();
  private readonly found: BlockedCall[] = [];

  constructor(private readonly max: number) {}

  /** A `tool_result` block of a `user` record. Any other block is ignored. */
  answer(block: unknown): void {
    if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") return;
    const id = block.tool_use_id;
    if (!this.pending.has(id)) return;
    const use = this.pending.get(id);
    this.pending.delete(id);
    putNewest(this.answered, id, true, ANSWERED_MAX);
    if (!use || block.is_error !== true) return;
    const text = textOf(block.content);
    const reason = classifyDenial(text);
    if (reason) this.add({ id, at: use.at, tool: use.tool, input: use.input, reason, text });
  }

  /** A `tool_use` block of an `assistant` record, whose record has this timestamp. Any other block is ignored. */
  call(block: unknown, timestamp: unknown): void {
    const parsed = toolUseOf(block, timestamp);
    if (!parsed || this.answered.has(parsed.id)) return;
    const { id, use } = parsed;

    if (!this.pending.has(id)) {
      putNewest(this.pending, id, use, PENDING_MAX);
      return;
    }

    // The same call again: keep the first. Another tool name for the same id: nothing may list it.
    const prior = this.pending.get(id);
    if (prior && prior.tool !== use.tool) this.pending.set(id, null);
  }

  /** The blocked calls, newest first. */
  calls(): BlockedCall[] {
    return [...this.found].reverse();
  }

  private add(call: BlockedCall): void {
    this.found.push(call);
    if (this.found.length > this.max) this.found.shift();
  }
}
