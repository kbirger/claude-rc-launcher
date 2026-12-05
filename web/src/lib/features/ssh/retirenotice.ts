import type { RetireResult } from "./api";

const where = (result: RetireResult) => `${result.account}@${result.address}`;

// The detail of the hub, without the periods at its end, or a default when it has none.
const detailOf = (result: RetireResult) => (result.detail ?? "").replace(/[\s.]+$/, "") || "the removal failed";

// A target with a provisioner leaves two lines and a script on the machine when the hub did not clean up.
function leftBehindAdvice(result: RetireResult, comments: string[]): { remove: string; script: string } {
  const lines = comments.join(" and ");
  const script = result.script ? ` You can also delete the provisioner script ${result.script}.` : "";
  const remove = `You can remove the lines that end with ${lines} from the authorized_keys file of ${where(result)}. They no longer work.${script}`;
  return { remove, script };
}

function leftBehindNotice(result: RetireResult, comments: string[]): string {
  const { remove, script } = leftBehindAdvice(result, comments);
  if (result.line === "manual") return `Retired ${result.id}. The hub did not clean up the machine. ${remove}`;
  const detail = detailOf(result);
  // The detail of the hub can name the lines already: do not say it twice.
  const named = comments.every((item) => detail.includes(item));
  return `Retired ${result.id}. The hub did not remove the key lines from ${where(result)}: ${detail}.${named ? "" : ` ${remove}`}${named && script ? script : ""}`;
}

// The notice for a target that has no lines left behind, by what the hub did with the key line.
function lineNotice(result: RetireResult): string {
  switch (result.line) {
    case "removed":
      return `Retired ${result.id}. The key line was removed from ${where(result)}.`;
    case "not-found":
      return `Retired ${result.id}. The key line was not on ${where(result)}.`;
    case "failed":
      return `Retired ${result.id}. The hub could not remove the key line from ${where(result)}: ${detailOf(result)}. You can remove the line that ends with claude-rc:${result.id} yourself. It no longer works.`;
    case "manual":
      return `Retired ${result.id}. You can remove the line that ends with claude-rc:${result.id} from the authorized_keys file of ${where(result)}. It no longer works.`;
    default:
      return result.line satisfies never;
  }
}

const leavesLines = (result: RetireResult, comments: string[]) =>
  comments.length > 0 && (result.line === "failed" || result.line === "manual");

/** The text of the one-time notice after a retire. */
export function retireNotice(result: RetireResult): string {
  const comments = result.comments ?? [];
  return leavesLines(result, comments) ? leftBehindNotice(result, comments) : lineNotice(result);
}
