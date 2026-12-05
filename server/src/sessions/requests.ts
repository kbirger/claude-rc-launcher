import { HttpError } from "../shared/HttpError";
import { isObject } from "../shared/requests";
import type { RuleList } from "./permrules";
import { checkRule, SettingsError } from "./SettingsFile";
import type { LayerScope } from "./SettingsFile";

/** The scopes that the node reads from a body. Whether the file can be written is decided by SettingsFile (managed is 403). */
export const NODE_SCOPES: readonly LayerScope[] = ["user", "project", "local", "legacy-local", "managed"];

export interface RuleEdit {
  scope: LayerScope;
  list: RuleList;
  rule: string;
  expectedHash: string | null;
  nudge: boolean;
}

/**
 * The body of an edit. `scopes` is the set that the route accepts. The rule gets the same checks as in SettingsFile
 * (list, length, control characters, shape), so a bad rule is refused before anything is forwarded.
 */
export function parseRuleEdit<Item extends LayerScope>(
  body: unknown,
  scopes: readonly Item[],
  options: { allowNudge?: boolean; remove?: boolean } = {},
): RuleEdit & { scope: Item } {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  const scope = scopeOf(body.scope, scopes);
  const list = stringOf(body.list, "list must be allow, ask or deny");
  const rule = stringOf(body.rule, "rule must be a string");
  const expectedHash = hashOf(body.expectedHash);
  const nudge = nudgeOf(body.nudge, list, options);
  checkRuleText(list, rule);
  return { scope, list: ruleListOf(list), rule, expectedHash, nudge };
}

/**
 * The `restart` flag of the body of a background start. An empty body means no restart. A body that is not a JSON object,
 * or a `restart` that is not a boolean, is 400.
 */
export function parseRestart(text: string): boolean {
  const trimmed = text.trim();
  let body: unknown = {};

  try {
    if (trimmed !== "") body = JSON.parse(trimmed);
  } catch {
    body = undefined;
  }

  const restart = isObject(body) ? body.restart : undefined;
  if (!isObject(body) || (restart !== undefined && typeof restart !== "boolean"))
    throw new HttpError(400, "restart must be true or false");
  return restart === true;
}

/** The scope of the body, one of the scopes that the route accepts. */
function scopeOf<Item extends LayerScope>(value: unknown, scopes: readonly Item[]): Item {
  const scope = scopes.find((item) => item === value);
  if (scope === undefined) throw new HttpError(400, `scope must be one of ${scopes.join(", ")}`);
  return scope;
}

function stringOf(value: unknown, message: string): string {
  if (typeof value !== "string") throw new HttpError(400, message);
  return value;
}

/** The hash that the caller saw, or null for a file that was not there. It must be given. */
function hashOf(value: unknown): string | null {
  if (value !== null && typeof value !== "string") throw new HttpError(400, "expectedHash must be a string or null");
  return value;
}

/** Whether to tell the session about the rule. Missing means no. Only an add to the allow list of a session can. */
function nudgeOf(value: unknown, list: string, options: { allowNudge?: boolean; remove?: boolean }): boolean {
  const nudge = value === undefined ? false : value;
  if (typeof nudge !== "boolean") throw new HttpError(400, "nudge must be true or false");
  if (nudge && !options.allowNudge) throw new HttpError(400, "nudge needs a session");
  if (nudge && options.remove) throw new HttpError(400, "nudge is not for a remove");
  if (nudge && list !== "allow") throw new HttpError(400, "nudge needs the allow list");
  return nudge;
}

/** The same checks as SettingsFile makes. A refusal is a 400. */
function checkRuleText(list: string, rule: string): void {
  try {
    checkRule(list, rule);
  } catch (error) {
    if (error instanceof SettingsError) throw new HttpError(400, error.message);
    throw error;
  }
}

/** The list of a name that checkRule accepted. */
function ruleListOf(name: string): RuleList {
  const list = RULE_LISTS.find((item) => item === name);
  if (list === undefined) throw new HttpError(400, "list must be allow, ask or deny");
  return list;
}

const RULE_LISTS: readonly RuleList[] = ["allow", "ask", "deny"];
