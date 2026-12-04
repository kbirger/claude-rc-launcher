import { isRecord } from "./transcript";

/**
 * needs_approval: the call needed a prompt and nobody could answer (a rule fixes it).
 * user_rejected: the user said no.
 * classifier: the auto mode classifier denied it, or gave no verdict.
 * deny_rule: a deny rule matched (no allow rule helps).
 * safety_check: a built-in guard stopped it.
 */
export type BlockReason = "needs_approval" | "user_rejected" | "classifier" | "deny_rule" | "safety_check";

export interface BlockedCall {
  id: string;
  at: string;
  tool: string;
  input: Record<string, unknown>;
  reason: BlockReason;
  text: string;
}

/** The first match wins, so the specific texts come first. */
const DENIALS: readonly [RegExp, BlockReason][] = [
  [/denied by a built-in Claude Code safety check/, "safety_check"],
  [/auto mode classifier/, "classifier"],
  [/has been denied by your rule|is blocked by an? (?:\w+ )?permission rule|denied by an? deny rule/, "deny_rule"],
  [/doesn't want to proceed with this tool use|The tool use was rejected/, "user_rejected"],
  [/has been denied because Claude Code is running in don't ask mode|needs approval/, "needs_approval"],
];

/** The reason for a tool result text, or undefined when the text is not a denial. */
export function classifyDenial(text: string): BlockReason | undefined {
  for (const [re, reason] of DENIALS) if (re.test(text)) return reason;
  return undefined;
}

/** The text of a tool result `content`: a string, or the text blocks of a list joined with nothing between them. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: unknown[] = content;
  return parts.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}
