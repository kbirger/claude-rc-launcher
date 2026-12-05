// Small helpers for the permission screens. They only use values the API gave.
import { resolve } from "$app/paths";
import type { ResolvedPathname } from "$app/types";
import { bashParts, suggestRules } from "./suggest";
import type { BlockedCall, BlockReason, Layer, LayerScope, Rule } from "./api";

const SCOPE_LABELS: Record<LayerScope, string> = {
  user: "User settings",
  project: "Shared project settings",
  local: "Local project settings",
  "legacy-local": "Local project settings (older place)",
  managed: "Managed settings",
};
export const scopeLabel = (scope: string): string => SCOPE_LABELS[scope as LayerScope] ?? scope;

const SCOPE_BADGES: Record<LayerScope, string> = {
  user: "User",
  project: "Project",
  local: "Local",
  "legacy-local": "Local (older)",
  managed: "Managed",
};
/** A short label for the badge of a rule: which file it comes from. */
export const scopeBadge = (scope: string): string => SCOPE_BADGES[scope as LayerScope] ?? scope;

export type FlatRule = { raw: string; scopes: string[]; shadowedBy?: Rule["shadowedBy"] };
export type RuleGroup = { list: Rule["list"]; title: string; rules: FlatRule[] };

// Claude Code evaluates deny, then ask, then allow, across all files. The first match wins, so this is the order of the groups.
const GROUPS = [
  ["deny", "Deny"],
  ["ask", "Ask"],
  ["allow", "Allow"],
] as const;

/**
 * The rules of all layers as one list for each of Deny, Ask and Allow. The same rule text in several files is one row with all
 * its scopes, in the order of the layers. `only` keeps the rules that this file holds (a kept rule still lists all its scopes).
 * A group with no rules is left out.
 */
export function flatRules(layers: Layer[], only?: string): RuleGroup[] {
  const groups: RuleGroup[] = [];

  for (const [list, title] of GROUPS) {
    const rules = mergeRules(layers, list).filter((flatRule) => only === undefined || flatRule.scopes.includes(only));
    if (rules.length > 0) groups.push({ list, title, rules });
  }

  return groups;
}

/** The rules of one list from all layers. A rule text that is in several layers is one row with all its scopes. */
function mergeRules(layers: Layer[], list: Rule["list"]): FlatRule[] {
  const byRaw = new Map<string, FlatRule>();

  for (const layer of layers) {
    for (const rule of layer.rules.filter((item) => item.list === list)) addToRow(byRaw, rule, layer.scope);
  }

  return [...byRaw.values()];
}

function addToRow(byRaw: Map<string, FlatRule>, rule: Rule, scope: string) {
  const row = byRaw.get(rule.raw) ?? { raw: rule.raw, scopes: [] };
  if (!row.scopes.includes(scope)) row.scopes.push(scope);
  if (rule.shadowedBy && !row.shadowedBy) row.shadowedBy = rule.shadowedBy;
  byRaw.set(rule.raw, row);
}

const REASON_LABELS: Record<BlockReason, string> = {
  needs_approval: "Needs approval",
  user_rejected: "You said no",
  classifier: "Auto mode",
  deny_rule: "Deny rule",
  safety_check: "Safety check",
};
export const reasonLabel = (blockReason: BlockReason): string => REASON_LABELS[blockReason] ?? blockReason;
/** A deny rule or a safety check is firm. The other reasons can be fixed with a rule. */
export const reasonVariant = (blockReason: BlockReason): "secondary" | "outline" | "destructive" =>
  blockReason === "deny_rule" || blockReason === "safety_check"
    ? "destructive"
    : blockReason === "needs_approval"
      ? "secondary"
      : "outline";

const MAX_SUMMARY = 300;
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "Read", "NotebookEdit"]);

/** What the call tried to do, in one short text: the command for Bash, the file for a file tool, else the tool name. */
export function summaryOf(pick: Pick<BlockedCall, "tool" | "input">): string {
  const str = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
  const text =
    pick.tool === "Bash"
      ? str(pick.input.command)
      : FILE_TOOLS.has(pick.tool)
        ? (str(pick.input.file_path) ?? str(pick.input.notebook_path))
        : undefined;
  const out = text ?? pick.tool;
  return out.length > MAX_SUMMARY ? `${out.slice(0, MAX_SUMMARY)}…` : out;
}

export const permissionsHref = (host: string, instance: string): ResolvedPathname =>
  resolve(`/permissions?${new URLSearchParams({ host, instance })}`);

export const CLASSIFIER_WARNING =
  "Auto mode blocked this call. A narrow allow rule, like the one below, clears it. A rule that allows any command, such as Bash(*), does not.";
export const RELOAD_MESSAGE = "The file changed. Reload.";
export const NUDGE_LABEL = "Tell the session to try again";
export const NUDGE_SENT = "Sent to the session. It may still wait for you to approve the message.";
export const NOT_LIVE_NOTE = "The session is not running.";
const NUDGE_FAILURES = {
  not_live: "The session is not running, so it was not told.",
  socket_refused: "The node did not trust the session's socket, so the session was not told.",
  send_failed: "The message could not be sent, so the session was not told.",
  unsupported: "This node cannot tell a session to try again.",
} as const;
export const nudgeFailure = (reason: keyof typeof NUDGE_FAILURES): string => NUDGE_FAILURES[reason];

/** A warning about the file that the edit changes. */
export function scopeWarning(scope: string): string | undefined {
  if (scope === "user") return "This applies to every project of this user.";
  if (scope === "project") return "This changes a file that git tracks. You must commit it.";
  return undefined;
}

/** A warning about the call that was blocked. The user_rejected case is an extra tap, not a text. */
export const blockWarning = (reason: BlockReason): string | undefined =>
  reason === "classifier" ? CLASSIFIER_WARNING : undefined;

export const listLabel = (list: Rule["list"]): string => list[0]!.toUpperCase() + list.slice(1);

/** The words around the rule and the path in the confirm line: "Add RULE to Allow in PATH" or "Remove RULE from Deny in PATH". */
export const confirmWords = (mode: "add" | "remove", list: Rule["list"]): [string, string] =>
  mode === "add" ? ["Add", `to ${listLabel(list)} in`] : ["Remove", `from ${listLabel(list)} in`];

// Matching is exact text, plus the simple prefix form `Bash(prefix *)`. It does not know the other wildcards or the rules of
// Claude Code for compound commands, so "probably fixed" is a hint and not a promise.
const BASH_RULE = /^Bash\(([\s\S]*)\)$/;

/** The prefix form: `body` ends in ` *`, and the part is the text before it or starts with that text and a space. */
function prefixCovers(body: string, part: string): boolean {
  if (!body.endsWith(" *")) return false;
  const prefix = body.slice(0, -2);
  return prefix !== "" && !prefix.includes("*") && (part === prefix || part.startsWith(`${prefix} `));
}

function bashRuleCovers(raw: string, part: string): boolean {
  if (part.includes("*")) return false;
  const body = BASH_RULE.exec(raw)?.[1];
  if (body === undefined) return false;
  return body === part || prefixCovers(body, part);
}

/** The pieces of a call that a rule must cover: each command of a Bash line, or each exact suggestion. */
function units(call: BlockedCall): Array<(raw: string) => boolean> {
  if (call.tool === "Bash")
    return typeof call.input.command === "string"
      ? bashParts(call.input.command).map((part) => (raw: string) => bashRuleCovers(raw, part))
      : [];
  return suggestRules(call)
    .filter((suggestRule) => !suggestRule.broad)
    .map((suggestRule) => (raw: string) => raw === suggestRule.raw);
}

const rulesOf = (layers: Layer[], list: Rule["list"]) =>
  layers.flatMap((layer) =>
    layer.rules.filter((rule) => rule.list === list).map((rule) => ({ raw: rule.raw, scope: layer.scope })),
  );

/** The deny rule that matches the call, with its file. Undefined when none is found. */
export function deniedBy(call: BlockedCall, layers: Layer[]): { raw: string; scope: string } | undefined {
  const us = units(call);
  return rulesOf(layers, "deny").find((rule) => us.some((matcher) => matcher(rule.raw)));
}

/**
 * True when an allow rule in a file that loaded fine covers every command of the call, and no deny or ask rule in any file
 * matches it. The call may then work on the next try, so the Allow button stays.
 */
export function probablyFixed(call: BlockedCall, layers: Layer[]): boolean {
  const us = units(call);
  if (us.length === 0) return false;
  const allow = rulesOf(
    layers.filter((layer) => layer.state === "ok"),
    "allow",
  );
  if (!us.every((matcher) => allow.some((rule) => matcher(rule.raw)))) return false;
  const stop = [...rulesOf(layers, "deny"), ...rulesOf(layers, "ask")];
  return !stop.some((rule) => us.some((matcher) => matcher(rule.raw)));
}
