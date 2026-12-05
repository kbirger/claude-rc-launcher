import type { User } from "../auth";
import type { SettingsPatch } from "../instances";
import type { parseRuleEdit } from "../sessions";
import { isObject } from "../shared/requests";
import type { AuditLines } from "./auditedcall";
import { forwardableStatus } from "./replystatus";

/** Who did what to which part of which host. The audit lines name each of them. */
export interface AuditTarget {
  user: User | undefined;
  host: string;
  instance: string;
  session?: string;
}

interface NodeReply {
  status: number;
  body: unknown;
}

const SPAWN_MODES = ["same-dir", "worktree"];
const RESULT_BY_CODE = new Map<unknown, string>([
  ["settings_refused", " result=refused"],
  ["settings_failed", " result=failed"],
  ["undo_failed", " result=undo_failed"],
]);
const isWrite = (method: string) => method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

/** One settings value for the audit line. Only a boolean or a known spawn mode gets through, so no node text can reach the log. */
const settingText = (value: unknown): string =>
  typeof value === "boolean" || (typeof value === "string" && SPAWN_MODES.includes(value)) ? String(value) : "?";

/** `<createSession>,<spawnMode>`, for example `true,same-dir`. A field that is not known or not sent is `?`. */
const settingsText = (value: unknown): string => {
  const record = isObject(value) ? value : {};
  return `${settingText(record.createSession)},${settingText(record.spawnMode)}`;
};

/** What a request for a file shows in the log: its status only, never the file name. */
function fileAccessKind(method: string, url: URL): string | undefined {
  if (method !== "GET") return undefined;
  if (/\/instances\/[^/]+\/sessions\/[^/]+\/download$/.test(url.pathname)) return "download";
  if (/\/instances\/[^/]+\/sessions\/[^/]+\/file$/.test(url.pathname) && url.searchParams.has("abs"))
    return "preview abs";
  return undefined;
}

/** The name of a user for a line. */
function auditUserName(user: User | undefined): string {
  return user?.username ?? user?.sub ?? "unknown";
}

/** `audit user=<who> role=<role> host=<host>`. The user is quoted when it holds a character that could split the line. */
function linePrefix(target: AuditTarget): string {
  const rawUser = auditUserName(target.user);
  const who = /^[\w.@:-]+$/.test(rawUser) ? rawUser : JSON.stringify(rawUser);
  return `audit user=${who} role=${target.user?.role ?? "read"} host=${target.host}`;
}

function statusLines(line: (status: number) => string): AuditLines<NodeReply> {
  return { answered: (reply) => line(forwardableStatus(reply.status)), failed: line };
}

function settingsOutcome(reply: NodeReply): string {
  const record = isObject(reply.body) ? reply.body : {};

  if (reply.status === 200) {
    const instance = isObject(record.instance) ? record.instance : {};
    return `old=${settingsText(record.previous)} new=${settingsText(instance.settings)} status=200`;
  }

  return `old=${settingsText(record.settings)}${RESULT_BY_CODE.get(record.code) ?? ""} status=${forwardableStatus(reply.status)}`;
}

/** Writes the lines for a request that the host routes answered: a download, a preview by `abs`, and every change. */
function logRequest(user: User | undefined, method: string, url: URL, status: number): void {
  const hostId = /\/hosts\/([^/]+)/.exec(url.pathname)?.[1] ?? "unknown";
  const prefix = `audit user=${auditUserName(user)} role=${user?.role ?? "read"} host=${hostId}`;
  const what = fileAccessKind(method, url);
  if (what) console.log(`${prefix} GET ${what} ${status}`);
  if (isWrite(method)) console.log(`${prefix} ${method} ${url.pathname} ${status}`);
}

/**
 * The settings audit line. Each settings value is `<createSession>,<spawnMode>`, for example `old=true,same-dir`.
 * want= is the request, old= and new= come from the node answer.
 */
function settingsLines(target: AuditTarget, patch: SettingsPatch): AuditLines<NodeReply> {
  const head = `${linePrefix(target)} action=settings instance=${target.instance} want=${settingsText(patch)}`;
  return {
    answered: (reply) => `${head} ${settingsOutcome(reply)}`,
    failed: (status) => `${head} status=${status}`,
  };
}

/** A rule edit. No file content and no text of a blocked call is written. */
function ruleEditLines(
  target: AuditTarget,
  method: "POST" | "DELETE",
  edit: ReturnType<typeof parseRuleEdit>,
): AuditLines<NodeReply> {
  const action = method === "POST" ? "add" : "remove";
  const line = (status: number) =>
    `${linePrefix(target)} action=${action} instance=${target.instance} scope=${edit.scope} list=${edit.list} rule=${JSON.stringify(edit.rule)} status=${status} nudge=${edit.nudge ? "on" : "off"}`;
  return statusLines(line);
}

function backgroundLines(target: AuditTarget, restart: boolean | undefined): AuditLines<NodeReply> {
  const line = (status: number) =>
    `${linePrefix(target)} action=background instance=${target.instance} session=${target.session} restart=${restart === true ? "on" : "off"} status=${status}`;
  return statusLines(line);
}

function stopLines(target: AuditTarget): AuditLines<NodeReply> {
  const line = (status: number) =>
    `${linePrefix(target)} action=stop instance=${target.instance} session=${target.session} status=${status}`;
  return statusLines(line);
}

/** The text of the audit lines of the host routes. Each line starts with `audit user=`. */
export class HostAuditLog {
  readonly userName = auditUserName;
  readonly logRequest = logRequest;
  readonly settings = settingsLines;
  readonly ruleEdit = ruleEditLines;
  readonly background = backgroundLines;
  readonly stop = stopLines;
}
