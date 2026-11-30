/*
 * The files a session touched, found by pairing the tool calls with their results in one known transcript.
 * This file only READS TRANSCRIPTS. See docs/session-files.md.
 * touchedIn reads the WHOLE transcript line by line (streamed), but parses only the lines that contain
 * "tool_use" or "tool_result".
 */
import { HostPlatform } from "../shared/HostPlatform";
import { PathRules } from "../shared/PathRules";
import { absRefused, within } from "../shared/paths";
import { dig, isRecord, parse } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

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

/** Sets `k` last in `m` (newest), and drops the oldest entries over `max`. */
function putNewest<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as Key);
}

interface Use {
  path: string;
  inside: boolean;
  tool: "write" | "edit";
  at: string;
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
  const fs = options.fs;
  const file = options.file;
  const platform = options.platform ?? HostPlatform.current().name;
  const path = PathRules.for(platform);
  const root = path.resolve(options.root);
  // tool_use id -> the call and its tool name, or null when the id was seen with two different calls (no result may
  // confirm it then).
  const pending = new Map<string, { use: Use; name: string } | null>();
  // Ids whose result was read: a later use with the same id is ignored.
  const answered = new Map<string, true>();
  const confirmed = new Map<string, Use>();
  const tried = new Map<string, Use>();

  try {
    for await (const line of fs.lines(file)) {
      // Most lines are prompts, answers and progress records: skip them before the costly parse. Only a line with a
      // tool_use or tool_result block can change the lists. A line that hides the word (a JSON escape) is skipped,
      // which can only leave a path out or unconfirmed (fail closed). "tool_use_id" does not contain `"tool_use"`.
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
      const record = parse(line);
      const content: unknown = dig(record, "message", "content");
      if (!Array.isArray(content)) continue;
      const blocks: unknown[] = content;

      if (record?.type === "user") {
        for (const block of blocks) {
          if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
          const id = block.tool_use_id;
          if (!pending.has(id)) continue;
          const use = pending.get(id)?.use;
          pending.delete(id);
          putNewest(answered, id, true, TOUCHED_MAX);
          if (!use || (block.is_error !== undefined && block.is_error !== false)) continue;
          putNewest(confirmed, use.path, use, TOUCHED_MAX);
          tried.delete(use.path);
        }

        continue;
      }

      if (record?.type !== "assistant") continue;

      for (const block of blocks) {
        if (!isRecord(block) || block.type !== "tool_use" || !isRecord(block.input) || typeof block.name !== "string")
          continue;
        const { name } = block;
        const raw =
          name === "NotebookEdit"
            ? block.input.notebook_path
            : name === "Write" || name === "Edit" || name === "MultiEdit"
              ? block.input.file_path
              : undefined;
        if (typeof raw !== "string" || raw.length === 0) continue;
        const resolved = path.resolve(root, raw);
        if (absRefused(resolved, { platform, dirs: options.dirs })) continue;
        const at = typeof record.timestamp === "string" ? record.timestamp : "";
        const use: Use = {
          path: resolved,
          inside: within(resolved, root),
          tool: name === "Write" ? "write" : "edit",
          at,
        };
        const id = block.id;
        // The same call again (same id, tool and resolved path): keep the first, ignore the repeat.
        const prior = typeof id === "string" ? pending.get(id) : undefined;
        if (prior?.name === name && prior.use.path === resolved) continue;
        if (!confirmed.has(resolved)) putNewest(tried, resolved, use, TOUCHED_MAX);
        if (typeof id !== "string" || answered.has(id)) continue;
        if (pending.has(id)) pending.set(id, null);
        else putNewest(pending, id, { use: use, name }, PENDING_MAX);
      }
    }
  } catch {
    // The transcript vanished or could not be read further: keep what was found.
  }

  const list = (map: Map<string, Use>, entry: boolean) =>
    [...map.values()].reverse().map((use): TouchedFile => ({ ...use, confirmed: entry }));
  return [...list(confirmed, true), ...list(tried, false)];
}
