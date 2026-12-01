export interface Identity {
  home: string;
  path: string;
  uid?: number;
  gid?: number;
  /**
   * The user switch of the platform: it wraps a command so that it runs as `uid` and `gid`. The platform code that sets
   * `uid` and `gid` also sets this. An identity with `uid` and `gid` but no switch runs nothing.
   */
  wrap?(cmd: string, args: string[]): { cmd: string; args: string[] };
}
export type IdentityFor = (user?: string) => Promise<Identity>;

/**
 * Wraps a command so it runs as the identity's user. The env REPLACES the child's whole environment. An identity without
 * `uid` and `gid` is the node's own user, so the command runs as it is. This fails closed: an identity with `uid` and
 * `gid` but no user switch throws, so that it never runs a command as the node's own user.
 */
export function asUser(
  id: Identity,
  cmd: string,
  args: string[],
): { cmd: string; args: string[]; env: Record<string, string> } {
  const env = {
    HOME: id.home,
    PATH: id.path,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    LANG: "C.UTF-8",
  };
  if (id.uid === undefined && id.gid === undefined) return { cmd, args, env };
  if (!id.wrap) throw new Error("the node has no user switch");
  return { ...id.wrap(cmd, args), env };
}
