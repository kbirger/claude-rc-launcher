import { ApiError } from "../../shared/http";
import type { Layer, NudgeResult, RuleEdit } from "./api";
import { RELOAD_MESSAGE } from "./format";

/** The two calls that change a rule file. The add call may answer with the result of the nudge. */
export type RuleCalls = {
  add: (ruleEdit: RuleEdit) => Promise<{ nudge?: NudgeResult }>;
  remove: (ruleEdit: RuleEdit) => Promise<unknown>;
};

const EDITABLE_SCOPES = new Set<Layer["scope"]>(["user", "project", "local"]);

/** Without a session, only the user file is in reach. */
export const inReach = (layer: Layer, session: string | undefined) => session !== undefined || layer.scope === "user";

const isWritableFile = (layer: Layer) =>
  layer.writable && layer.path !== null && (layer.state === "ok" || layer.state === "missing");

/** Whether the sheet offers this file for a change. */
export const canOffer = (layer: Layer, session: string | undefined) =>
  inReach(layer, session) && isWritableFile(layer) && EDITABLE_SCOPES.has(layer.scope);

/** The text for a change that failed: a changed file asks for a reload, any other error shows its message. */
export function saveErrorText(caught: unknown): string {
  if (caught instanceof ApiError && caught.status === 409) return RELOAD_MESSAGE;
  return caught instanceof Error ? caught.message : "The change failed.";
}

/**
 * Adds or removes one rule. Gives the result of the nudge when the person asked for it (and for an older node that
 * answers without one), and nothing when the sheet can close.
 */
export async function saveRule(
  mode: "add" | "remove",
  ruleEdit: RuleEdit,
  asked: boolean,
  calls: RuleCalls,
): Promise<NudgeResult | null> {
  if (mode === "remove") {
    await calls.remove(ruleEdit);
    return null;
  }

  const out = await calls.add(asked ? { ...ruleEdit, nudge: true } : ruleEdit);
  // An older node ignores the flag and answers without a `nudge` key.
  if (out.nudge || asked) return out.nudge ?? { sent: false, reason: "unsupported" };
  return null;
}
