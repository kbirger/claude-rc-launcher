import { isObject } from "../shared/requests";
import { NODE_SCOPES } from "./requests";

/** What one rule edit tells the audit log. `body` is the request body as it came, `caller` and `instance` as the route saw them. */
export interface EditAudit {
  caller: string;
  instance: string;
  body: unknown;
  action: "add" | "remove";
  status: number;
  /** "off", "sent", or the reason that the nudge was not sent. */
  nudge: string;
}

/** A request value is printed bare only when it is in its known set, else as "?". */
function known(value: unknown, set: readonly string[]): string {
  return typeof value === "string" && set.includes(value) ? value : "?";
}

/** The caller comes from the login, and is JSON-quoted when it has anything but plain name characters. */
function callerOf(raw: string): string {
  return /^[\w.@:-]+$/.test(raw) ? raw : JSON.stringify(raw);
}

/**
 * The one audit line of an edit (caller, instance, scope, action, list, rule, status, nudge). The rule is written with
 * JSON.stringify. The line never holds file content or text of a blocked call, and a request value cannot forge a field.
 */
export function auditLine(audit: EditAudit): string {
  const record = isObject(audit.body) ? audit.body : {};
  const instance = /^[0-9a-f]{12}$/.test(audit.instance) ? audit.instance : "?";
  const scope = known(record.scope, NODE_SCOPES);
  const list = known(record.list, ["allow", "ask", "deny"]);
  const rule = JSON.stringify(typeof record.rule === "string" ? record.rule : "?");
  return `audit caller=${callerOf(audit.caller)} instance=${instance} scope=${scope} action=${audit.action} list=${list} rule=${rule} status=${audit.status} nudge=${audit.nudge}`;
}
