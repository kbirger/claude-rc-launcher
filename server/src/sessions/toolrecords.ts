import { dig, isRecord, parse } from "./transcript";

/** A transcript record that can hold tool blocks: its type, its time and the blocks of its message content. */
export interface ToolRecord {
  type: unknown;
  timestamp: unknown;
  blocks: unknown[];
}

/**
 * The tool record of a transcript line, or undefined for a line that cannot hold a tool call or result.
 * Most lines are prompts, answers and progress records: they are skipped before the costly parse. Only a line with a
 * tool_use or tool_result block can change a list. A line that hides the word (a JSON escape) is skipped, which can
 * only leave a path or a call out (fail closed). "tool_use_id" does not contain `"tool_use"`.
 */
export function toolRecordOf(line: string): ToolRecord | undefined {
  if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return undefined;
  const record = parse(line);
  const content: unknown = dig(record, "message", "content");
  if (!record || !Array.isArray(content)) return undefined;
  const blocks: unknown[] = content;
  return { type: record.type, timestamp: record.timestamp, blocks };
}

/** True for a `tool_result` block that names its call. */
export function isToolResult(block: unknown): block is Record<string, unknown> & { tool_use_id: string } {
  return isRecord(block) && block.type === "tool_result" && typeof block.tool_use_id === "string";
}

/** Sets `key` last in `map` (newest), and drops the oldest entries over `max`. */
export function putNewest<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as Key);
}
