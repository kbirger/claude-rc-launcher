import { expect } from "bun:test";
import { findSetpriv } from "../../../src/platform/linux/asuser";
import { asUser } from "../../../src/shared/asuser";
import type { Identity } from "../../../src/shared/asuser";
import { defined } from "../../support";

/**
 * Whether this host has setpriv at a fixed path. The switch of a real Linux identity looks for setpriv when it wraps a
 * command, so a check of the wrapped command needs it. Nothing runs it.
 */
export const hostHasSetpriv = findSetpriv() !== undefined;

/** Checks the command line that asUser gives for the identity: setpriv from the fixed list, as `uid` and `gid`. Nothing runs. */
export function expectSwitch(identity: Identity | undefined, uid: number, gid: number): void {
  const wrapped = asUser(defined(identity), "git", ["status"]);
  expect({ cmd: wrapped.cmd, args: wrapped.args }).toEqual({
    cmd: defined(findSetpriv()),
    args: ["--reuid", String(uid), "--regid", String(gid), "--init-groups", "--", "git", "status"],
  });
}
