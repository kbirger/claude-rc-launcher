/*
 * The files a session touched, found by pairing the tool calls with their results in one known transcript.
 * This file only READS TRANSCRIPTS. See docs/session-files.md.
 * touchedIn reads the WHOLE transcript line by line (streamed), but parses only the lines that contain
 * "tool_use" or "tool_result".
 */
import { HostPlatform } from "../shared/HostPlatform";
import { FileCallReader } from "./FileCallReader";
import { TouchedTracker } from "./TouchedTracker";
import type { TouchedFile } from "./TouchedTracker";
import { dig, parse } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

export type { TouchedFile } from "./TouchedTracker";

/** A transcript record that can hold tool blocks: its type, its time and the blocks of its message content. */
interface ToolRecord {
  type: unknown;
  timestamp: unknown;
  blocks: unknown[];
}

/**
 * The tool record of a transcript line, or undefined for a line that cannot change the lists.
 * Most lines are prompts, answers and progress records: they are skipped before the costly parse. Only a line with a
 * tool_use or tool_result block can change the lists. A line that hides the word (a JSON escape) is skipped, which can
 * only leave a path out or unconfirmed (fail closed). "tool_use_id" does not contain `"tool_use"`.
 */
function toolRecordOf(line: string): ToolRecord | undefined {
  if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return undefined;
  const record = parse(line);
  const content: unknown = dig(record, "message", "content");
  if (!record || !Array.isArray(content)) return undefined;
  const blocks: unknown[] = content;
  return { type: record.type, timestamp: record.timestamp, blocks };
}

/** A `user` record holds the results. An `assistant` record holds the calls. Any other record type changes nothing. */
function applyRecord(record: ToolRecord, reader: FileCallReader, tracker: TouchedTracker): void {
  if (record.type === "user") {
    for (const block of record.blocks) tracker.answer(block);
    return;
  }

  if (record.type !== "assistant") return;

  for (const block of record.blocks) {
    const call = reader.read(block, record.timestamp);
    if (call) tracker.call(call);
  }
}

/**
 * Files Claude wrote or edited with Write, Edit, MultiEdit and NotebookEdit.
 * This is a lower bound: files that Claude made through Bash (redirects, cp, mv, sed -i) leave no trace here.
 *
 * What it reads: the whole transcript, line by line, but it parses only lines that contain "tool_use" or
 * "tool_result" (see transcript.ts for examples). An `assistant` record holds the call: a `tool_use` block
 * with an `id`, the tool `name`, and `input.file_path` (`input.notebook_path` for NotebookEdit). A later `user` record
 * holds the answer: a `tool_result` block whose `tool_use_id` is that id, with `is_error` when the call failed.
 * A relative path is resolved against the session folder. A path that absRefused refuses is left out (see `dirs`).
 *
 * A path is `confirmed` only when a tool_use in an `assistant` record has a tool_result with the same id in a later
 * `user` record, and that result has no `is_error` or `is_error: false`. A call that was denied, failed, was
 * interrupted or is still running wrote nothing, so it is not confirmed. Only confirmed paths may be served.
 * Claude Code can write several entries for one API response while it streams, so the same tool_use can appear more
 * than once. A repeat with the same id, the same tool name and the same resolved path is the same call: the first is
 * kept and the repeat is ignored (the rest of its input is not compared). A repeat with another tool name or another
 * path poisons the id.
 * Fail closed: a use without a string id, two kept uses with the same id and a different tool or path, a result before
 * its use, a result from any other record type, and a use dropped from the full pending list (1000, oldest first) never
 * confirm. A first use that is skipped before the pending list (a path that is not a string, a path that absRefused
 * refuses, a tool that is not a file tool) is not tracked: a later use with the same id and another path can still be
 * confirmed by the result. That is safe because the abs gate checks the path again when it is served.
 * A path that was confirmed once stays confirmed. A later failed call does not change its time, tool or place.
 *
 * The answer lists the confirmed paths first, newest first, then the unconfirmed ones (each path once), newest first,
 * so that the Touched list can still show what Claude tried. Each list keeps at most 10000 paths.
 */
export async function touchedIn(options: {
  fs: TranscriptFs;
  file: string;
  root: string;
  /** Path rules to use (tests). */
  platform?: NodeJS.Platform;
  /**
   * The node's state folders. A path that `absRefused` refuses (these folders, /proc, /sys and /dev, and on Windows
   * a path that is not a drive-letter path) is left out of the list, so the list shows only what the `abs` gate serves.
   */
  dirs?: readonly string[];
}): Promise<TouchedFile[]> {
  const reader = new FileCallReader(options.root, options.platform ?? HostPlatform.current().name, options.dirs);
  const tracker = new TouchedTracker();

  try {
    for await (const line of options.fs.lines(options.file)) {
      const record = toolRecordOf(line);
      if (record) applyRecord(record, reader, tracker);
    }
  } catch {
    // The transcript vanished or could not be read further: keep what was found.
  }

  return tracker.files();
}
