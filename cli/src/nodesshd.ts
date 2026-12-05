import { runSshdCommand } from "../../server/src/platform/linux/sshdcommand";
import type { SshdDropin } from "../../server/src/ssh";
import { ExitError } from "./creds";

export const SSHD_USAGE = "usage: claude-rc node sshd install|check|remove";

const SSHD_WORDS = new Set(["install", "check", "remove"]);

/** Without a drop-in there is no machine to work on. A wrong word still gets the usage. */
function refuseWithoutDropin(sub: string | undefined, err: (line: string) => void): never {
  if (sub !== undefined && SSHD_WORDS.has(sub)) throw new ExitError("node sshd has no sshd to work on", 1);
  err(SSHD_USAGE);
  throw new ExitError("", 2);
}

/**
 * `claude-rc node sshd install|check|remove`: the sshd drop-in that makes sshd read `~/.ssh/authorized_keys.claude-rc`.
 * The text comes from the same command as `claude-rc-launcher sshd-dropin`. It prints its own lines, so the error that
 * ends a failed word has no message.
 */
export async function nodeSshd(options: {
  args: string[];
  out: (line: string) => void;
  err: (line: string) => void;
  /** The sshd of the machine. The entry point of the command-line client gives it. Tests give a fake one. */
  dropin: SshdDropin | undefined;
  platform?: NodeJS.Platform;
}): Promise<void> {
  // A second word is an error: `undefined` makes the command print the usage.
  const sub = options.args.length === 1 ? options.args[0] : undefined;
  const { dropin } = options;
  if (!dropin) refuseWithoutDropin(sub, options.err);
  const code = await runSshdCommand(sub, {
    dropin,
    out: options.out,
    err: options.err,
    platform: options.platform ?? process.platform,
  });
  if (code !== 0) throw new ExitError("", code === 2 ? 2 : 1);
}
