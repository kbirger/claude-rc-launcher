import type { Flags } from "./args";
import { ExitError } from "./creds";

/** Refuses the words that a command does not take. `extra` is what is left after the words that it takes. */
export function rejectExtraWords(extra: string[], usage: string): void {
  if (extra.length === 0) return;
  throw new ExitError(`unexpected argument${extra.length > 1 ? "s" : ""}: ${extra.join(" ")}. ${usage}`, 1);
}

/** Refuses the first flag that is not in `allowed`. `command` is the name of the command in the message. */
export function rejectOtherFlags(flags: Flags, allowed: string[], command: string, usage: string): void {
  const stray = Object.keys(flags).find((key) => !allowed.includes(key));
  if (stray) throw new ExitError(`--${stray} does not apply to ${command}. ${usage}`, 1);
}
