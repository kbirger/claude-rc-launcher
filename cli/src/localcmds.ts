import type { Flags } from "./args";
import type { CommandContext, LocalCommand } from "./context";
import { ExitError } from "./creds";
import { nodeRoots, ROOTS_USAGE } from "./noderoots";
import { nodeUpdate } from "./nodesetup";
import { nodeSshd, SSHD_USAGE } from "./nodesshd";
import { rejectExtraWords, rejectOtherFlags } from "./refusals";
import { loginCommand, logoutCommand } from "./signin";
import { sshRequest, sshTargets, SSH_OFF_MESSAGE } from "./sshcmd";
import { selfUpdate } from "./update";
import { checkAllNodesFlags, parseNodeIds } from "./updateall";

const SSH_USAGE = "usage: claude-rc ssh targets | claude-rc ssh request <target> [--minutes <n>] [--reason <text>]";
const UPDATE_USAGE = "usage: claude-rc update [--release <tag>] [--all-nodes | --node <id>[,<id>...]]";
const NODE_UPDATE_USAGE = "usage: claude-rc node update [--binary <file>] [--release <tag>]";

type SshRequest = { kind: "targets" } | { kind: "request"; target: string };

/** Reads the words after `ssh`. Anything but `targets` or `request <target>` is the usage error. */
function parseSshWords(args: string[]): SshRequest {
  const [sub, target, ...extra] = args;
  if (sub === "targets" && !target) return { kind: "targets" };
  if (sub === "request" && target && extra.length === 0) return { kind: "request", target };
  throw new ExitError(SSH_USAGE, 1);
}

/** The control socket of the node of this instance, with the token when there is one. */
function sshControl(context: CommandContext): { control: string; token?: string } {
  const environ = context.env.environ ?? process.env;
  const control = environ.CLAUDE_RC_SSH_CONTROL;
  const token = environ.CLAUDE_RC_SSH_TOKEN;
  if (!control) throw new ExitError(SSH_OFF_MESSAGE, 1);
  return { control, ...(token ? { token } : {}) };
}

/** `--minutes` as a whole number, or `undefined` when it is not given. */
function parseMinutes(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const minutes = Number(text);
  if (!Number.isInteger(minutes) || minutes < 1) throw new ExitError("--minutes must be a whole number of minutes", 1);
  return minutes;
}

/** `ssh targets` and `ssh request`. `ssh target` and `ssh slots` go to the hub instead. These two talk to the control socket of the node of this instance and to no hub. */
async function sshWithoutHub(context: CommandContext): Promise<number | undefined> {
  if (context.args[0] === "target" || context.args[0] === "slots") return undefined;
  const request = parseSshWords(context.args);
  const socket = sshControl(context);
  const { out } = context.io;

  if (request.kind === "targets") {
    await sshTargets({ ...socket, out });
    return 0;
  }

  const minutes = parseMinutes(context.flags.minutes);
  const { reason } = context.flags;
  await sshRequest({
    ...socket,
    targetId: request.target,
    ...(minutes === undefined ? {} : { minutes }),
    ...(reason === undefined ? {} : { reason }),
    out,
  });
  return 0;
}

/** The flags that `update` takes. The hub flags are only for `--all-nodes` and `--node`. */
function updateFlagsAllowed(flags: Flags, viaHub: boolean): string[] {
  return [
    "release",
    "json",
    "help",
    "version",
    ...(viaHub ? ["hub"] : []),
    ...(flags["all-nodes"] ? ["all-nodes"] : []),
    ...(flags.node !== undefined ? ["node"] : []),
  ];
}

/** Checks the node flags of `update` before anything runs. */
function checkNodeFlags(flags: Flags): void {
  if (flags.node !== undefined) {
    parseNodeIds(flags);
    checkAllNodesFlags(flags, "--node");
  } else if (flags["all-nodes"]) checkAllNodesFlags(flags);
}

/**
 * `update` without `--all-nodes` and `--node` replaces this binary. It works on any machine with the compiled binary
 * and talks to no hub. With one of them it goes through the hub, so it needs the login.
 */
async function updateWithoutHub(context: CommandContext): Promise<number | undefined> {
  const { args, flags, io, env } = context;
  rejectExtraWords(args, UPDATE_USAGE);
  checkNodeFlags(flags);
  const viaHub = flags["all-nodes"] === true || flags.node !== undefined;
  rejectOtherFlags(flags, updateFlagsAllowed(flags, viaHub), "update", UPDATE_USAGE);
  if (viaHub) return undefined;
  await selfUpdate({ flags, out: io.out, ...(env.sys ? { sys: env.sys } : {}) });
  return 0;
}

/** `node update` works on the node machine only and talks to no hub. */
async function nodeUpdateWithoutHub(context: CommandContext): Promise<number> {
  const { args, flags, io, env } = context;
  rejectExtraWords(args.slice(1), NODE_UPDATE_USAGE);
  rejectOtherFlags(flags, ["binary", "release", "json", "help"], "node update", NODE_UPDATE_USAGE);
  await nodeUpdate({ flags, out: io.out, ...(env.sys ? { sys: env.sys } : {}) });
  return 0;
}

/** `node sshd` works on this machine only. Its output is plain text only, so `--json` is refused too. */
async function nodeSshdWithoutHub(context: CommandContext): Promise<number> {
  const { args, flags, io, env } = context;
  rejectOtherFlags(flags, ["help"], "node sshd", SSHD_USAGE);
  await nodeSshd({
    args: args.slice(1),
    out: io.out,
    err: io.err,
    dropin: env.sshdDropin,
  });
  return 0;
}

/** `node roots` works on the node machine only. */
async function nodeRootsWithoutHub(context: CommandContext): Promise<number> {
  const { args, flags, io, env } = context;
  rejectOtherFlags(flags, ["config", "no-restart", "json", "help"], "node roots", ROOTS_USAGE);
  await nodeRoots({ args: args.slice(1), flags, out: io.out, ...(env.sys ? { sys: env.sys } : {}) });
  return 0;
}

const NODE_COMMANDS_WITHOUT_HUB = new Map<string, LocalCommand>([
  ["update", nodeUpdateWithoutHub],
  ["sshd", nodeSshdWithoutHub],
  ["roots", nodeRootsWithoutHub],
]);

/** The `node` commands that need no login. `node setup` and `node config` need it. */
function nodeWithoutHub(context: CommandContext): Promise<number | undefined> {
  const run = NODE_COMMANDS_WITHOUT_HUB.get(context.args[0]);
  return run ? run(context) : Promise.resolve(undefined);
}

/** The commands that may run without a login. A handler returns `undefined` when this call needs the hub. */
export const LOCAL_COMMANDS = new Map<string, LocalCommand>([
  ["login", loginCommand],
  ["logout", logoutCommand],
  ["ssh", sshWithoutHub],
  ["update", updateWithoutHub],
  ["node", nodeWithoutHub],
]);
