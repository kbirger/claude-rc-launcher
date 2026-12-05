/*
 * Pure helpers for Claude Code permission rules: `Tool` or `Tool(specifier)`, kept in `permissions.allow`, `permissions.ask`
 * and `permissions.deny` of a settings file. They read nothing and write nothing.
 *
 * Claude Code evaluates deny, then ask, then allow, across all settings files. The first match wins, so an allow rule cannot
 * undo a deny or an ask rule. markShadowed marks such allow rules. It matches by exact text, and a bare `Tool` deny or ask
 * rule also covers every `Tool(...)` rule of that tool. It is not a copy of the Claude Code matcher (see the design spec).
 */

import { isObject } from "../shared/requests";

export type RuleList = "allow" | "ask" | "deny";
export interface ParsedRule {
  tool: string;
  specifier?: string;
}
export interface Rule {
  raw: string;
  list: RuleList;
  tool: string;
  specifier?: string;
}
export type MarkedRule = Rule & { scope: string; shadowedBy?: { scope: string; list: "ask" | "deny"; raw: string } };

const LISTS: readonly RuleList[] = ["allow", "ask", "deny"];

/** The tool is the text before the first "(", the specifier is the text up to the last ")". Undefined for a malformed rule. */
export function parseRule(raw: string): ParsedRule | undefined {
  if (raw.length === 0) return undefined;
  const open = raw.indexOf("(");
  if (open === -1) return { tool: raw };
  if (open === 0 || !raw.endsWith(")")) return undefined;
  return { tool: raw.slice(0, open), specifier: raw.slice(open + 1, -1) };
}

export function formatRule(parsedRule: ParsedRule): string {
  return parsedRule.specifier === undefined ? parsedRule.tool : `${parsedRule.tool}(${parsedRule.specifier})`;
}

/** The rule of one entry of a list, or the warning for an entry that Claude Code would skip too. */
function entryResult(list: RuleList, entry: unknown): { rule: Rule } | { warning: string } {
  if (typeof entry !== "string") return { warning: `permissions.${list} has an entry that is not a string` };
  const parsedRule = parseRule(entry);
  if (!parsedRule) return { warning: `permissions.${list} has a malformed rule: ${JSON.stringify(entry)}` };
  const specifier = parsedRule.specifier === undefined ? {} : { specifier: parsedRule.specifier };
  return { rule: { raw: entry, list, tool: parsedRule.tool, ...specifier } };
}

/** The rules and the warnings of one list of the permissions object. A list that is missing gives nothing. */
function listResult(perms: Record<string, unknown>, list: RuleList): { rules: Rule[]; warnings: string[] } {
  const rules: Rule[] = [];
  const warnings: string[] = [];
  const entries = perms[list];
  if (entries === undefined) return { rules, warnings };
  if (!Array.isArray(entries)) return { rules, warnings: [`permissions.${list} is not an array`] };
  const items: unknown[] = entries;

  for (const entry of items) {
    const result = entryResult(list, entry);
    if ("rule" in result) rules.push(result.rule);
    else warnings.push(result.warning);
  }

  return { rules, warnings };
}

/** The rules of one settings document, with a warning for each part that Claude Code would skip too. */
export function rulesOf(doc: Record<string, unknown>): { rules: Rule[]; warnings: string[] } {
  const rules: Rule[] = [];
  const warnings: string[] = [];
  const perms = doc.permissions;
  if (perms === undefined) return { rules, warnings };
  if (!isObject(perms)) return { rules, warnings: ["permissions is not an object"] };

  for (const list of LISTS) {
    const part = listResult(perms, list);
    rules.push(...part.rules);
    warnings.push(...part.warnings);
  }

  return { rules, warnings };
}

/** Flattens the layers (highest precedence first) and marks each allow rule that a deny or ask rule overrides. A deny wins over an ask. */
export function markShadowed(layers: { scope: string; rules: Rule[] }[]): MarkedRule[] {
  const blockers = blockersOf(layers);

  return layers.flatMap((layer) =>
    layer.rules.map((rule): MarkedRule => {
      const shadowedBy = rule.list === "allow" ? shadowOf(blockers, rule) : undefined;
      return { ...rule, scope: layer.scope, ...(shadowedBy ? { shadowedBy } : {}) };
    }),
  );
}

interface Blocker {
  scope: string;
  list: "ask" | "deny";
  rule: Rule;
}

/** The ask and deny rules of all layers, highest precedence first. */
function blockersOf(layers: { scope: string; rules: Rule[] }[]): Blocker[] {
  return layers.flatMap((layer) =>
    layer.rules.flatMap((rule) => (rule.list === "allow" ? [] : [{ scope: layer.scope, list: rule.list, rule }])),
  );
}

/** The first blocker of a list that has the same text as the allow rule, or is a bare rule of the same tool. */
function findBlocker(blockers: Blocker[], allow: Rule, list: "ask" | "deny"): Blocker | undefined {
  return blockers.find(
    (blocker) =>
      blocker.list === list &&
      (blocker.rule.raw === allow.raw || (blocker.rule.specifier === undefined && blocker.rule.tool === allow.tool)),
  );
}

/** What overrides an allow rule: a deny rule first, else an ask rule. */
function shadowOf(blockers: Blocker[], allow: Rule): MarkedRule["shadowedBy"] {
  const found = findBlocker(blockers, allow, "deny") ?? findBlocker(blockers, allow, "ask");
  return found && { scope: found.scope, list: found.list, raw: found.rule.raw };
}

/** The indent of the first indented line: "\t", or the number of spaces. Two spaces when there is none. */
export function detectIndent(text: string): string | number {
  const match = /^([ \t]+)\S/m.exec(text);
  if (!match) return 2;
  const ws = match[1];
  return ws.startsWith("\t") ? "\t" : ws.length;
}

function parseDoc(text: string): Record<string, unknown> {
  const doc: unknown = JSON.parse(text);
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    throw new Error("the settings document is not a JSON object");
  return doc as Record<string, unknown>;
}

/** The `permissions` object of the document. With `create`, a missing one is added. */
function permissionsOf(doc: Record<string, unknown>, create: boolean): Record<string, unknown> | undefined {
  let perms = doc.permissions;

  if (perms === undefined) {
    if (!create) return undefined;
    perms = doc.permissions = {};
  }

  if (typeof perms !== "object" || perms === null || Array.isArray(perms))
    throw new Error("permissions is not an object");
  return perms as Record<string, unknown>;
}

/** The permissions object and the list in it. Creates them when `create` is true. Throws when one has the wrong type. */
function listOf(doc: Record<string, unknown>, list: RuleList, create: true): unknown[];
function listOf(doc: Record<string, unknown>, list: RuleList, create: false): unknown[] | undefined;

function listOf(doc: Record<string, unknown>, list: RuleList, create: boolean): unknown[] | undefined {
  const record = permissionsOf(doc, create);
  if (!record) return undefined;
  let arr = record[list];

  if (arr === undefined) {
    if (!create) return undefined;
    arr = record[list] = [];
  }

  if (!Array.isArray(arr)) throw new Error(`permissions.${list} is not an array`);
  const items: unknown[] = arr;
  return items;
}

/** Adds `raw` to a list. Keeps unknown keys, key order and the indent. A rule that is already there gives `changed: false`. */
export function withRule(text: string | null, list: RuleList, raw: string): { text: string; changed: boolean } {
  if (text === null) return { text: JSON.stringify({ permissions: { [list]: [raw] } }, null, 2) + "\n", changed: true };
  const doc = parseDoc(text);
  const arr = listOf(doc, list, false);
  if (arr?.includes(raw)) return { text, changed: false };
  listOf(doc, list, true).push(raw);
  return { text: JSON.stringify(doc, null, detectIndent(text)) + "\n", changed: true };
}

/** Removes `raw` from a list. The list stays, even when empty. A rule that is not there gives `changed: false`. */
export function withoutRule(text: string, list: RuleList, raw: string): { text: string; changed: boolean } {
  const doc = parseDoc(text);
  const arr = listOf(doc, list, false);
  if (!arr?.includes(raw)) return { text, changed: false };
  const kept = arr.filter((item) => item !== raw);
  (doc.permissions as Record<string, unknown>)[list] = kept;
  return { text: JSON.stringify(doc, null, detectIndent(text)) + "\n", changed: true };
}
