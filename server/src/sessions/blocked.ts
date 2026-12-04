/*
 * The tool calls that Claude Code blocked in one known transcript, found by pairing each call with its result.
 * This file only READS TRANSCRIPTS, as touched.ts does. See docs/superpowers/specs/2026-11-14-permissions-design.md.
 *
 * A blocked call is a `tool_use` block (in an `assistant` record) with a later `tool_result` block (in a `user` record)
 * that has `is_error: true` and a known denial text. A command that failed by itself (exit code 1) also has `is_error: true`,
 * so the text decides. The texts are Claude Code internals and can change with a version: DENIALS (denials.ts) is the
 * one table to update. A denial with a text
 * that is not in the table is not listed (a lower bound, like the touched list).
 */
import { BlockedTracker } from "./BlockedTracker";
import type { BlockedCall } from "./denials";
import { toolRecordOf } from "./toolrecords";
import type { ToolRecord } from "./toolrecords";
import type { TranscriptFs } from "./transcriptfs";

export { classifyDenial } from "./denials";
export type { BlockedCall, BlockReason } from "./denials";

const DEFAULT_MAX = 200;

/** A `user` record holds the results. An `assistant` record holds the calls. Any other record type changes nothing. */
function applyRecord(record: ToolRecord, tracker: BlockedTracker): void {
  if (record.type === "user") {
    for (const block of record.blocks) tracker.answer(block);
  } else if (record.type === "assistant") {
    for (const block of record.blocks) tracker.call(block, record.timestamp);
  }
}

/**
 * The blocked calls of one transcript, newest first, at most `max` (default 200).
 * It reads the whole transcript line by line and parses only the lines that contain "tool_use" or "tool_result".
 * Fail closed: a result before its use, a result for an id that was seen with two different tool names, a repeat of a
 * use after its result, and a use dropped from the full pending list (1000, oldest first) never give an entry.
 * A repeat of the same tool_use id with the same tool name is the same call (Claude Code can write several records for
 * one response while it streams): the first is kept.
 */
export async function blockedIn(options: { fs: TranscriptFs; file: string; max?: number }): Promise<BlockedCall[]> {
  const tracker = new BlockedTracker(options.max ?? DEFAULT_MAX);

  try {
    for await (const line of options.fs.lines(options.file)) {
      const record = toolRecordOf(line);
      if (record) applyRecord(record, tracker);
    }
  } catch {
    // The transcript vanished or could not be read further: keep what was found.
  }

  return tracker.calls();
}
