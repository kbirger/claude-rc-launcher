import { existsSync } from "node:fs";
import type { DirOwner } from "../../instances";
import type { Identity, IdentityFor } from "../../shared/asuser";

// The user switch of a Linux node: setpriv, which a root node runs to start a command as an instance user. The Linux
// code that builds an identity with a uid and a gid sets its `wrap` here. Code outside platform/linux/ never names
// setpriv, so a node without this switch has none, and asUser refuses an identity that needs one.

/**
 * Where setpriv may live. The node runs setpriv as root, so the program must never come from a PATH search: the
 * PATH of the instance user holds folders of that user, which could hold a program with this name.
 */
const SETPRIV_PATHS = ["/usr/bin/setpriv", "/bin/setpriv", "/usr/sbin/setpriv", "/sbin/setpriv"];

/** The first fixed path that exists, or undefined. `exists` is for tests. */
export function findSetpriv(exists: (path: string) => boolean = existsSync): string | undefined {
  return SETPRIV_PATHS.find((path) => exists(path));
}

/**
 * The user switch for `uid` and `gid`. It looks for setpriv each time it wraps a command, not when it is built, so an
 * identity can be built on a host without setpriv. `findProgram` is for tests.
 */
export function setprivWrap(
  uid: number,
  gid: number,
  findProgram: () => string | undefined = findSetpriv,
): NonNullable<Identity["wrap"]> {
  return (cmd, args) => {
    // The command that runs before the switch of user is an absolute path. The command after `--` runs as the user.
    const setpriv = findProgram();
    if (setpriv === undefined) throw new Error("setpriv is not installed");
    return {
      cmd: setpriv,
      args: ["--reuid", String(uid), "--regid", String(gid), "--init-groups", "--", cmd, ...args],
    };
  };
}

/** An identity that runs as `uid` and `gid`, with the setpriv switch for them. */
export function switchedIdentity(base: { home: string; path: string }, uid: number, gid: number): Identity {
  return { ...base, uid, gid, wrap: setprivWrap(uid, gid) };
}

/**
 * The identity of a node that runs as root for a non-root service user. An identity without a uid is the service user,
 * so it gets the ids of the dir owner and the switch for them. With no dir owner the identity runs as the node itself.
 * An identity that has a uid is given as it is.
 */
export function withDirOwner(identityFor: IdentityFor, dirOwner: () => Promise<DirOwner | undefined>): IdentityFor {
  return async (user) => {
    const id = await identityFor(user);
    if (id.uid !== undefined) return id;
    const owner = await dirOwner();
    return owner ? switchedIdentity(id, owner.uid, owner.gid) : id;
  };
}
