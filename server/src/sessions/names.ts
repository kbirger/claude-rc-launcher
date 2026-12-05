/*
 * The name of a session, read from its transcript. This file only READS TRANSCRIPTS. See docs/session-files.md.
 * readName reads from the start up to the first real prompt (at most 256 KB, or 2 MB past a /compact summary), and the last 256 KB for title
 * records. Its result is cached by file size and modification time.
 */
import type { Found } from "./scan";
import { dig, isRecord, parse, SESSION_ID } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

/**
 * Where a name came from. The order of trust is `live` and `custom` (someone set it, it is what the app shows), then
 * `ai`, then `agent`, then `prompt` (the first real prompt), then `default` (made by Claude Code, last resort).
 */
export type NameSource = "live" | "custom" | "ai" | "agent" | "prompt" | "default";
export const NAME_RANK: Record<NameSource, number> = { live: 4, custom: 4, ai: 3, agent: 2, prompt: 1, default: 0 };
export interface NameInfo {
  name: string;
  source: NameSource;
}

interface CacheValue {
  size: number | undefined;
  mtimeMs: number;
  name: string | undefined;
  source?: NameSource;
  /** The last `bridgeSessionId` of a `bridge-session` record in the head or tail window. */
  bridgeId?: string;
  /** The last `gitBranch` in the tail window: the branch the session is on now. */
  branch?: string;
  /** The session that took over this one (see `movedTo`). */
  continuedIn?: string;
}
export interface NameCache {
  get(file: string): CacheValue | undefined;
  set(file: string, cacheValue: CacheValue): void;
}

/** A bounded map: when full, the oldest entry goes. */
export function newNameCache(max = 2000): NameCache {
  const map = new Map<string, CacheValue>();
  return {
    get: (file) => map.get(file),
    set(key, cacheValue) {
      map.delete(key);
      map.set(key, cacheValue);

      for (const oldest of map.keys()) {
        if (map.size <= max) break;
        map.delete(oldest);
      }
    },
  };
}

const NAME_WINDOW = 256 * 1024;
/** After /compact the transcript starts with the summary, and the first prompt can come far below it (the work of the old session is not kept, but the tool output that follows can be large). The read goes on this many bytes past the summary. */
const COMPACT_WINDOW = 2 * 1024 * 1024;
const NAME_MAX = 80;

const NOT_PROMPT = [
  "<command-name>",
  "<local-command",
  "<system-reminder",
  "<command-message",
  "Caveat:",
  "[Request interrupted",
];

/** The summary that /compact puts at the start of a transcript. */
function isCompactSummary(record: Record<string, unknown>): boolean {
  return record.isCompactSummary === true;
}

/** A "user" record that Claude Code wrote, not the user: a meta record or a compact summary. */
function writtenByClaudeCode(record: Record<string, unknown>): boolean {
  return record.isMeta === true || isCompactSummary(record);
}

/** The text of a real user prompt, or undefined for records Claude Code wrote, command echoes and system messages. */
function promptText(record: Record<string, unknown>): string | undefined {
  if (record.type !== "user" || writtenByClaudeCode(record)) return undefined;
  const content: unknown = dig(record, "message", "content");
  let text: unknown = content;

  if (Array.isArray(content)) {
    const blocks: unknown[] = content;
    const block = blocks.find(
      (candidate) => isRecord(candidate) && candidate.type === "text" && typeof candidate.text === "string",
    );
    text = dig(block, "text");
  }

  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0 || NOT_PROMPT.some((item) => trimmed.startsWith(item))) return undefined;
  return trimmed;
}

export function tidy(raw: string | undefined): string | undefined {
  // Drop format and control characters (bidi overrides, zero-width characters) and collapse whitespace, so that a
  // name cannot look like another one. A joined emoji (it uses U+200D) is shown as its parts.
  // Format characters go first, because \s also matches U+FEFF. Control characters go after the collapse, so that a
  // tab or a line feed still becomes a space.
  const trimmed = (raw ?? "")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (trimmed.length === 0) return undefined;
  // Cut on code points, not UTF-16 units, so that an emoji is never split in half.
  const points = Array.from(trimmed);
  return points.length > NAME_MAX ? points.slice(0, NAME_MAX).join("").trimEnd() + "..." : trimmed;
}

interface Titles {
  custom?: string;
  ai?: string;
  agent?: string;
}
const TITLE_KINDS = ['"custom-title"', '"ai-title"', '"agent-name"'];
const BRIDGE_KIND = '"bridge-session"';
const MAX_BRIDGE_ID = 256;
const MAX_BRANCH = 256;
const BRANCH_KEY = '"gitBranch":"';
const BRANCH_FIELD = /"gitBranch":("(?:[^"\\]|\\.)*")/;

function isBranch(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_BRANCH;
}

/** The `gitBranch` of a record line, taken without parsing the whole record. Only a string of 1 to 256 characters counts. */
function branchOfLine(line: string): string | undefined {
  if (!line.includes(BRANCH_KEY)) return undefined;
  const quoted = BRANCH_FIELD.exec(line)?.[1];
  if (quoted === undefined) return undefined;

  try {
    const branch: unknown = JSON.parse(quoted);
    return isBranch(branch) ? branch : undefined;
  } catch {
    return undefined;
  }
}

/** The `bridgeSessionId` of a `bridge-session` record, only when it is a string of 1 to 256 characters. */
function bridgeIdOf(record: Record<string, unknown>): string | undefined {
  const id = record.bridgeSessionId;
  return record.type === "bridge-session" && typeof id === "string" && id.length > 0 && id.length <= MAX_BRIDGE_ID
    ? id
    : undefined;
}

const MOVED_KIND = '"continued-in"';

/**
 * The session that this one moved to, after the line. Claude Code writes `continued-in` when it hands a session to a
 * background copy with a new id. A message after the record means that someone used the old session again: the two
 * are then separate. Claude Code internals: it can change with a version, and then both rows show.
 */
function movedTo(before: string | undefined, line: string): string | undefined {
  // Parse only the lines that can change the answer.
  if (before === undefined && !line.includes(MOVED_KIND)) return undefined;
  return movedBy(before, parse(line));
}

/** What one record of the tail says about the move. */
function movedBy(before: string | undefined, record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return before;
  if (record.type === "user" || record.type === "assistant") return undefined;
  if (record.type !== "continued-in") return before;
  const id = String(record.continuedInSessionId);
  return SESSION_ID.test(id) ? id : before;
}

/** For each title record type: the title that it sets, and the field of the record that holds it. */
const TITLE_RECORDS = new Map<unknown, { title: keyof Titles; field: string }>([
  ["custom-title", { title: "custom", field: "customTitle" }],
  ["ai-title", { title: "ai", field: "aiTitle" }],
  ["agent-name", { title: "agent", field: "agentName" }],
]);

/** A title that is empty once whitespace is collapsed is ignored on purpose, so the next kind of name is used. */
function takeTitle(titles: Titles, record: Record<string, unknown>): void {
  const kind = TITLE_RECORDS.get(record.type);
  if (!kind) return;
  const value = record[kind.field];
  if (typeof value === "string" && tidy(value)) titles[kind.title] = value;
}

/** What a window of the transcript says: its titles, the last bridge id, and the first real prompt (head) or the last branch (tail). */
interface WindowRead {
  titles: Titles;
  bridgeId?: string;
  first?: string;
  branch?: string;
  continuedIn?: string;
}

/** Takes one head record into the read. Gives the byte limit that the record asks for: more room after a compact summary, else 0. */
function takeHeadRecord(read: WindowRead, record: Record<string, unknown>, bytes: number): number {
  takeTitle(read.titles, record);
  read.bridgeId = bridgeIdOf(record) ?? read.bridgeId;
  read.first = promptText(record);
  return isCompactSummary(record) ? bytes + COMPACT_WINDOW : 0;
}

/** Reads the head, to the first real prompt, at most 256 KB (2 MB past a compact summary). A failed read keeps what was found. */
async function readHead(fs: TranscriptFs, file: string): Promise<WindowRead> {
  const read: WindowRead = { titles: {} };
  let bytes = 0;
  let limit = NAME_WINDOW;

  try {
    for await (const line of fs.lines(file)) {
      bytes += line.length + 1;
      const record = parse(line);

      if (record) limit = Math.max(limit, takeHeadRecord(read, record, bytes));
      if (read.first !== undefined || bytes > limit) break;
    }
  } catch {
    // keep what was found
  }

  return read;
}

/** Takes one line of the tail into the read. */
function takeTailLine(read: WindowRead, line: string): void {
  read.branch = branchOfLine(line) ?? read.branch;
  read.continuedIn = movedTo(read.continuedIn, line);
  // Most tail lines are tool calls and results: skip them before the costly parse.
  if (!TITLE_KINDS.some((item) => line.includes(item)) && !line.includes(BRIDGE_KIND)) return;
  const record = parse(line);
  if (!record) return;
  takeTitle(read.titles, record);
  read.bridgeId = bridgeIdOf(record) ?? read.bridgeId;
}

/** Reads the tail (last 256 KB): the title records, the bridge id and the branch. A failed read keeps what was found. */
async function readTail(fs: TranscriptFs, file: string): Promise<WindowRead> {
  const read: WindowRead = { titles: {} };

  try {
    for (const line of (await fs.tail?.(file, NAME_WINDOW)) ?? []) {
      takeTailLine(read, line);
    }
  } catch {
    // keep what was found
  }

  return read;
}

function pickName(raw: string | undefined, source: NameSource): NameInfo | undefined {
  const name = tidy(raw);
  return name ? { name, source } : undefined;
}

/** The name from the titles, best kind first. Tail titles beat head titles of the same kind. */
function infoOf(head: WindowRead, tail: WindowRead): NameInfo | undefined {
  return (
    pickName(tail.titles.custom ?? head.titles.custom, "custom") ??
    pickName(tail.titles.ai ?? head.titles.ai, "ai") ??
    pickName(tail.titles.agent ?? head.titles.agent, "agent") ??
    pickName(head.first, "prompt")
  );
}

/** Read the head (to the first real prompt, at most 256 KB) and the tail (last 256 KB). Tail titles beat head titles of the same kind. */
async function readName(
  fs: TranscriptFs,
  file: string,
): Promise<Pick<CacheValue, "bridgeId" | "branch" | "continuedIn"> & { info: NameInfo | undefined }> {
  const head = await readHead(fs, file);
  const tail = await readTail(fs, file);
  const { branch, continuedIn } = tail;
  return { info: infoOf(head, tail), bridgeId: tail.bridgeId ?? head.bridgeId, branch, continuedIn };
}

/** The cache entry of a transcript: read once per file size and modification time. */
async function entryOf(fs: TranscriptFs, found: Found, cache: NameCache): Promise<CacheValue> {
  const hit = cache.get(found.file);
  if (hit && hit.size === found.size && hit.mtimeMs === found.mtimeMs) return hit;
  const { info, ...rest } = await readName(fs, found.file);
  const value: CacheValue = {
    size: found.size,
    mtimeMs: found.mtimeMs,
    name: info?.name,
    source: info?.source,
    ...rest,
  };
  cache.set(found.file, value);
  return value;
}

/** The name of the transcript and where it came from. Cached by file size and modification time. */
export async function nameInfoOf(fs: TranscriptFs, found: Found, cache: NameCache): Promise<NameInfo | undefined> {
  const value = await entryOf(fs, found, cache);
  return value.name && value.source ? { name: value.name, source: value.source } : undefined;
}

/** The last Remote Control bridge id that a `bridge-session` record of the transcript names (the tail wins over the head). Same cache entry as `nameInfoOf`. */
export async function transcriptBridgeId(
  fs: TranscriptFs,
  found: Found,
  cache: NameCache,
): Promise<string | undefined> {
  return (await entryOf(fs, found, cache)).bridgeId;
}

/** The branch the session is on now: the last `gitBranch` in the tail of the transcript. Same cache entry as `nameInfoOf`. */
export async function transcriptBranch(fs: TranscriptFs, found: Found, cache: NameCache): Promise<string | undefined> {
  return (await entryOf(fs, found, cache)).branch;
}

/** The session that this transcript moved to (see `movedTo`). Same cache entry as `nameInfoOf`. */
export async function transcriptContinuedIn(
  fs: TranscriptFs,
  found: Found,
  cache: NameCache,
): Promise<string | undefined> {
  return (await entryOf(fs, found, cache)).continuedIn;
}

/** The names that one session can have, from the places that know them. Each one is already tidy. */
export interface NameParts {
  /** The name in the running-session file. */
  live?: string;
  /** True when Claude Code made `live` up (see `nameIsDefault` in live.ts). */
  liveIsDefault?: boolean;
  /** The name of the first transcript of the chain, when `/clear` joined several. The app names the whole connection from it. */
  chain?: string;
  /** The name from this transcript: a title, or the first real prompt (see readName). */
  transcript?: string;
}

/**
 * The name of a session. This is the only place that orders the sources:
 * 1. A live name that someone set. The Claude app shows it, and it changes while the session runs.
 * 2. The name of the first transcript of the chain.
 * 3. The name of this transcript.
 * 4. A live name that Claude Code made up. It comes last: the titles in the transcript say more.
 */
export function chooseName(nameParts: NameParts): string | undefined {
  const set = nameParts.liveIsDefault ? undefined : nameParts.live;
  return set ?? nameParts.chain ?? nameParts.transcript ?? nameParts.live;
}

export async function nameOf(fs: TranscriptFs, found: Found, cache: NameCache): Promise<string | undefined> {
  return (await nameInfoOf(fs, found, cache))?.name;
}
