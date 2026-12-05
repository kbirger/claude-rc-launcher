import { ApiError } from "../../shared/http";
import type { NudgeResult, RuleEdit } from "./api";
import { RELOAD_MESSAGE } from "./format";

/** The two calls that change a rule file. The add call may answer with the result of the nudge. */
export type RuleCalls = {
  add: (ruleEdit: RuleEdit) => Promise<{ nudge?: NudgeResult }>;
  remove: (ruleEdit: RuleEdit) => Promise<unknown>;
};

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
