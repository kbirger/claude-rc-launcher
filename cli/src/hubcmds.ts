import { runCommand } from "./commands";
import type { CommandName } from "./commands";
import type { HubCommand, HubContext } from "./context";
import { ExitError } from "./creds";
import { hostAdd, hostRemove, hostRename } from "./hostcmd";
import { nodeConfig } from "./nodecmd";
import { nodeSetup } from "./nodesetup";
import { rejectExtraWords } from "./refusals";
import { sshSlots } from "./sshslots";
import {
  sshTargetAdd,
  sshTargetProvisioner,
  sshTargetUpdate,
  SSH_TARGET_PROVISIONER_USAGE,
  SSH_TARGET_UPDATE_USAGE,
  SSH_TARGET_USAGE,
} from "./sshtarget";
import { readHidden, runProgram } from "./terminal";
import { updateAll, updateNodes } from "./updateall";

const SSH_SLOTS_USAGE = "usage: claude-rc ssh slots";
const ALL_SSH_TARGET_USAGES = `${SSH_TARGET_USAGE}\n${SSH_TARGET_UPDATE_USAGE}\n${SSH_TARGET_PROVISIONER_USAGE}`;
const HOST_USAGE =
  "usage: claude-rc host add <id> --url <https-url> ... | claude-rc host rename <id> <name> | claude-rc host remove <id>";
const NODE_USAGE =
  "usage: claude-rc node config|setup --listen <address> [--names <name,name,...>] [--port <n>] [--name <n>] [--roots </dir,/dir>] | claude-rc node update [--binary <file>] [--release <tag>] | claude-rc node roots list|add|remove | claude-rc node sshd install|check|remove";
const NAMES_SPACE_HINT =
  "A space after a comma in --names splits it into a separate argument: write the names without spaces, like --names a,b";

/** The instance, file system and host-list commands of `runCommand`. */
export const INSTANCE_COMMANDS: readonly CommandName[] = [
  "whoami",
  "hosts",
  "ls",
  "mkdir",
  "list",
  "start",
  "stop",
  "logs",
  "clone",
  "repos",
  "gh-login",
  "settings",
];

type TargetRunner = (context: HubContext, id: string) => Promise<void>;

/** `ssh target update <id>`: replaces the nodes of a target. */
const updateTarget: TargetRunner = ({ flags, hub, creds, env, io }, id) =>
  sshTargetUpdate({
    id,
    flags,
    hub,
    hubUrl: creds.hub,
    readSecret: env.readSecret ?? readHidden,
    out: io.out,
    ...(env.sleep ? { sleep: env.sleep } : {}),
  });

/** The options that `ssh target add` and `ssh target provisioner` share. */
function targetOptions({ flags, hub, creds, env, io }: HubContext, id: string) {
  return {
    id,
    flags,
    hub,
    hubUrl: creds.hub,
    readLine: env.readLine,
    readSecret: env.readSecret ?? readHidden,
    runLocal: env.runLocal ?? runProgram,
    out: io.out,
    ...(env.sleep ? { sleep: env.sleep } : {}),
  };
}

const SSH_TARGET_COMMANDS = new Map<string, { run: TargetRunner; usage: string }>([
  ["update", { run: updateTarget, usage: SSH_TARGET_UPDATE_USAGE }],
  [
    "provisioner",
    { run: (context, id) => sshTargetProvisioner(targetOptions(context, id)), usage: SSH_TARGET_PROVISIONER_USAGE },
  ],
  ["add", { run: (context, id) => sshTargetAdd(targetOptions(context, id)), usage: ALL_SSH_TARGET_USAGES }],
]);

/** `ssh slots`: the unlock slots of the hub. */
async function sshSlotsCommand({ args, hub, io }: HubContext): Promise<number> {
  if (args.length > 1) throw new ExitError(SSH_SLOTS_USAGE, 1);
  await sshSlots(hub, io.out);
  return 0;
}

/** `ssh target add|update|provisioner <id>` and `ssh slots`. They go through the hub, as the owner, with the saved login. */
async function sshCommand(context: HubContext): Promise<number> {
  return context.args[0] === "slots" ? sshSlotsCommand(context) : sshTargetCommand(context);
}

/** `ssh target add|update|provisioner <id>`. */
async function sshTargetCommand(context: HubContext): Promise<number> {
  const [, word, id, ...extra] = context.args;
  const command = SSH_TARGET_COMMANDS.get(word);
  if (!command || !id || extra.length > 0) throw new ExitError(command?.usage ?? ALL_SSH_TARGET_USAGES, 1);
  await command.run(context, id);
  return 0;
}

/** `update --all-nodes` and `update --node`. */
async function updateThroughHub({ flags, hub, io, env }: HubContext): Promise<number> {
  const run = flags.node !== undefined ? updateNodes : updateAll;
  await run({ flags, hub, out: io.out, err: io.err, ...(env.sys ? { sys: env.sys } : {}) });
  return 0;
}

/** `node setup`: installs this machine as a node. */
async function nodeSetupCommand({ flags, hub, creds, io, env }: HubContext): Promise<void> {
  await nodeSetup({
    flags,
    hubUrl: creds.hub,
    hub,
    out: io.out,
    ask: (question) => env.readLine(question),
    ...(env.sys ? { sys: env.sys } : {}),
  });
}

/** `node config`: writes the config file of this node. */
async function nodeConfigCommand({ flags, hub, creds, io, env }: HubContext): Promise<void> {
  await nodeConfig({ flags, hubUrl: creds.hub, hub, out: io.out, ...(env.nodeFs ? { fs: env.nodeFs } : {}) });
}

const NODE_COMMANDS = new Map<string, (context: HubContext) => Promise<void>>([
  ["setup", nodeSetupCommand],
  ["config", nodeConfigCommand],
]);

/** `node setup` and `node config`. */
async function nodeCommand(context: HubContext): Promise<number> {
  rejectExtraWords(context.args.slice(1), NAMES_SPACE_HINT);
  const run = NODE_COMMANDS.get(context.args[0]);
  if (!run) throw new ExitError(NODE_USAGE, 1);
  await run(context);
  return 0;
}

type HostRunner = (context: HubContext, id: string, newName: string | undefined) => Promise<void>;

const HOST_COMMANDS = new Map<string, HostRunner>([
  [
    "rename",
    (context, id, newName) => {
      if (!newName) throw new ExitError(HOST_USAGE, 1);
      return hostRename(id, newName, context.hub, context.io.out);
    },
  ],
  ["add", ({ flags, hub, env, io }, id) => hostAdd({ id, flags, hub, readLine: env.readLine, out: io.out })],
  ["remove", ({ hub, io }, id) => hostRemove(id, hub, io.out)],
]);

/** `host add|rename|remove <id>`. */
async function hostCommand(context: HubContext): Promise<number> {
  const [sub, id, newName] = context.args;
  const run = HOST_COMMANDS.get(sub);
  if (!run || !id) throw new ExitError(HOST_USAGE, 1);
  await run(context, id, newName);
  return 0;
}

/** The instance commands, found by name. */
function instanceCommandName(name: string): CommandName | undefined {
  return INSTANCE_COMMANDS.find((candidate) => candidate === name);
}

const HUB_COMMANDS = new Map<string, HubCommand>([
  ["ssh", sshCommand],
  ["update", updateThroughHub],
  ["node", nodeCommand],
  ["host", hostCommand],
]);

/** True when `name` is a command of this file or of `runCommand`. */
export function isHubCommand(name: string): boolean {
  return HUB_COMMANDS.has(name) || instanceCommandName(name) !== undefined;
}

/** Runs a command that needs the login. */
export async function runHubCommand(context: HubContext): Promise<number> {
  const handler = HUB_COMMANDS.get(context.name);
  if (handler) return handler(context);
  const name = instanceCommandName(context.name);
  if (!name) throw new ExitError(`unknown command "${context.name}"`, 1);
  const { args, flags, hub, io, env } = context;
  await runCommand(name, {
    args,
    flags,
    hub,
    out: io.out,
    ...(env.sleep ? { sleep: env.sleep } : {}),
    readLine: env.readLine,
  });
  return 0;
}
