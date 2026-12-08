// The filter and the sort of the Sessions list. The choices are saved per tab in sessionStorage, like the node filter.
import type { GlobalSession } from "./api";
import { sessionState } from "./format";
import { sortSessions } from "./sessionorder";

export type StatusKey = "busy" | "idle" | "offline";
export type TypeKey = "remote-control" | "server" | "background" | "terminal" | "script";
export type SortKey = "recent" | "memory";
/** `status` and `type` are the checked choices (empty: any). `grouped` is the grouping by node and instance. */
export type ListOptions = { status: StatusKey[]; type: TypeKey[]; sort: SortKey; grouped: boolean };

export const STATUS_KEYS: readonly StatusKey[] = ["busy", "idle", "offline"];
export const TYPE_KEYS: readonly TypeKey[] = ["remote-control", "server", "background", "terminal", "script"];
const SORT_KEYS: readonly SortKey[] = ["recent", "memory"];

export const DEFAULT_OPTIONS: ListOptions = { status: [], type: [], sort: "recent", grouped: true };
export const LIST_OPTIONS_KEY = "claude-rc-list-options";

/** A live session with no known status counts as idle, like `sessionState`. */
export function statusOf(session: GlobalSession): StatusKey {
  const state = sessionState(session);
  return state.busy ? "busy" : state.live ? "idle" : "offline";
}

/** A row passes when it fits any checked status and any checked type. An empty part passes every row. */
export function matchesOptions(session: GlobalSession, options: ListOptions): boolean {
  if (options.status.length > 0 && !options.status.includes(statusOf(session))) return false;
  if (options.type.length === 0) return true;

  return options.type.some((key) =>
    key === "remote-control" ? sessionState(session).remoteControl : session.origin === key,
  );
}

const newestFirst = (left: GlobalSession, right: GlobalSession): number =>
  left.lastActiveAt < right.lastActiveAt ? 1 : left.lastActiveAt > right.lastActiveAt ? -1 : 0;
const byId = (left: GlobalSession, right: GlobalSession): number =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

/**
 * The default sort with grouping keeps the order of `sortSessions` (running first). Every other case is a pure order:
 * by time, or by memory with the rows that have no number last. A new array.
 */
export function sortRows(rows: readonly GlobalSession[], options: ListOptions): GlobalSession[] {
  if (options.sort === "recent" && options.grouped) return sortSessions([...rows]);
  if (options.sort === "recent") return [...rows].sort((left, right) => newestFirst(left, right) || byId(left, right));

  return [...rows].sort((left, right) => {
    const missing = Number(left.memory === undefined) - Number(right.memory === undefined);
    return missing || (right.memory ?? 0) - (left.memory ?? 0) || newestFirst(left, right) || byId(left, right);
  });
}

export const filterCount = (options: ListOptions): number => options.status.length + options.type.length;
export const isDefaultSort = (options: ListOptions): boolean => options.sort === "recent" && options.grouped;

const known = <Key extends string>(value: unknown, allowed: readonly Key[]): Key[] =>
  Array.isArray(value) ? allowed.filter((key) => value.includes(key)) : [];

// sessionStorage can be missing or throw (private windows, blocked storage); the list must work without it.
function parseOptions(value: unknown): ListOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ...DEFAULT_OPTIONS };
  const stored = value as Record<string, unknown>;

  return {
    status: known(stored.status, STATUS_KEYS),
    type: known(stored.type, TYPE_KEYS),
    sort: SORT_KEYS.find((key) => key === stored.sort) ?? DEFAULT_OPTIONS.sort,
    grouped: typeof stored.grouped === "boolean" ? stored.grouped : DEFAULT_OPTIONS.grouped,
  };
}

export function readOptions(): ListOptions {
  try {
    return parseOptions(JSON.parse(sessionStorage.getItem(LIST_OPTIONS_KEY) ?? "null"));
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
}

export function writeOptions(options: ListOptions): void {
  try {
    sessionStorage.setItem(LIST_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // The storage can be blocked. Then the choice is not saved.
  }
}
