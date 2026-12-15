import { spawn } from "node:child_process";
import readline from "node:readline/promises";
import { VERSION } from "../../server/src/shared/version";
import { parseCli } from "./args";
import type { Flags } from "./args";
import type { CommandContext, Env, Io } from "./context";
import { ExitError, credsPath } from "./creds";
import { isHubCommand, runHubCommand } from "./hubcmds";
import { LOCAL_COMMANDS } from "./localcmds";
import { openHubSession } from "./signin";
import { processSudoDeps, sudoCommand } from "./sudocmd";
import { clientSshdDropin } from "./wiring";

export type { Env } from "./context";

export const USAGE = `claude-rc: manage claude-rc-launcher from the terminal

Usage: claude-rc <command> [flags]

Commands:
  login --hub <url> [--no-browser]   sign in through the browser
  logout                             forget the saved login
  whoami                             show the signed-in user
  hosts                              list hosts
  list                               list instances      (--host <id>)
  start <path> [--name <n>] [--user <u>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]
                                     start an instance   (--host <id>)
  settings <id> [--create-session|--no-create-session] [--spawn <same-dir|worktree>] [--yes]
                                     show or change the settings of an instance (--host <id>)
                                     a change restarts a running instance. A paused one only saves it.
  stop <id>                          stop an instance    (--host <id>)
  logs <id> [--lines <n>]            show instance logs  (--host <id>)
  ls [path] [--user <u>]             list directories    (--host <id>)
  mkdir <parent> <name> [--user <u>] make a directory    (--host <id>)
  clone <repo> <parent> [--user <u>] [--name <n>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]
                                     clone a GitHub repo and start it (--host <id>)
  repos [--user <u>]                 list your GitHub repos (--host <id>)
  gh-login [--user <u>]              sign in to GitHub     (--host <id>)
  host add <id> --url <https-url> [--name n] [--server-name n] [--fingerprint f] [--force]
  host remove <id>
  update [--release tag] [--all-nodes | --node id[,id...]]
                                     update this claude-rc binary (--all-nodes: every node, the hub, then this binary;
                                     --node: only the named nodes, in that order)
  node setup --listen <ip> [--hub url] [--name n] [--roots /a,/b] [--service-user u] [--binary file] [--release tag] [--force] [--no-sshd]
                 [--interactive] [--sudo --sudo-user u... [--sudo-issuer url --sudo-client-id id --sudo-approver u...
                  (--sudo-key-fingerprint hex | --sudo-key-file file)]
                  [--sudo-device-key file --sudo-device-fingerprint hex [--sudo-device-name text]]...]
                                     install, start and register this machine as a node
                                     (--no-sshd: do not install the sshd drop-in for the dedicated key file)
                                     (--sudo: also set up sudo approval, with claude-rc-launcher elevate install)
  node sshd install|check|remove     the sshd drop-in that makes sshd read ~/.ssh/authorized_keys.claude-rc (root)
  node roots list [--config file] [--json]
                                     list the root folders of this node
  node roots add <dir> [--config file] [--no-restart]
                                     add a root folder to this node and restart it
  node roots remove <dir> [--config file] [--no-restart]
                                     remove a root folder from this node and restart it
  ssh targets                        list the machines that this instance may ask to reach
  ssh request <target> [--minutes n] [--reason text]
                                     ask the owner for SSH access and wait (inside an instance)
  sudo [--reason text] [--runas user] -- <command> [args...]
                                     ask the owner to approve one root command, then run it (inside an instance)
  ssh target add <id> --type <t> --account <user> --node <ids> (--address <host> --identity <file> | --managed <host id>)
                                     [--port n] [--key-file name] [--fingerprint f] [--provisioner] [--no-test]
                                     (--provisioner: an external linux, synology or dropbear target also gets a provisioner key)
                                     (--key-file: managed linux or synology, a file in ~/.ssh that starts with authorized_keys)
                                     add a machine that sessions may ask to reach
  ssh target update <id> --node <id>[,<id>...] [--yes]
                                     replace the nodes of a target. With a provisioner it waits for one approval
                                     (--yes: confirm a list that allows none of the addresses that work now).
                                     Without a provisioner an external target prints the new key line
                                     (not dropbear: its line has no address limit and stays the same)
  ssh target provisioner <id> --identity <file> [--fingerprint f] [--no-test]
                                     install the provisioner key on an external target, or install it again
  ssh slots                          list the unlock methods (passkeys and passphrase) of the SSH keys
  node update [--binary file] [--release tag]
                                     update this node's server binary and restart it
  node config --listen <addr> [--names <a,b>] [--port n] [--name n] [--roots /a,/b] [--output file|-] [--force]
                                     write this node's config.toml with the hub's values filled in

Flags for every command: --host <id> (default local), --json, --help
  --version                          print the version`;

/**
 * The program that opens `url` in the default browser. On Windows it is not `cmd /c start`: cmd reads every `&`
 * in the URL as a command separator, so the browser would get only the text before the first `&`. rundll32 gets the
 * URL as one argument and never goes through cmd.
 */
export function browserCommand(platform: NodeJS.Platform, url: string): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

function openBrowser(url: string): Promise<void> {
  const [cmd, args] = browserCommand(process.platform, url);
  return new Promise((resolve, reject) => {
    const childProcess = spawn(cmd, args, { stdio: "ignore", detached: true });
    childProcess.once("error", reject);
    childProcess.once("spawn", () => {
      childProcess.unref();
      resolve();
    });
  });
}

export function terminalEnv(): Env {
  return {
    credsFile: credsPath(),
    open: openBrowser,
    sshdDropin: clientSshdDropin(),
    async readLine(prompt, signal) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });

      try {
        return await rl.question(prompt, signal ? { signal } : {});
      } finally {
        rl.close();
      }
    },
  };
}

/** Whether `name` is a command of this program. */
function isKnownCommand(name: string): boolean {
  return LOCAL_COMMANDS.has(name) || isHubCommand(name);
}

/** Runs one command line. A command that needs no login runs first. The others get the login of the user. */
async function dispatch(context: CommandContext): Promise<number> {
  const local = await LOCAL_COMMANDS.get(context.name)?.(context);
  if (local !== undefined) return local;
  return runHubCommand(await openHubSession(context));
}

/** The text of a command that ended with an error. */
function reportExit(error: unknown, io: Io): number {
  if (!(error instanceof ExitError)) throw error;
  // An empty message: the command printed its own lines already.
  if (error.message) io.err(error.message);
  return error.code;
}

/** Prints the version or the usage when the command line asks for it. True when it printed one. */
function printInfo(command: string[], flags: Flags, io: Io): boolean {
  if (flags.version) {
    io.out(`claude-rc ${VERSION}`);
    return true;
  }

  if (flags.help || command.length === 0) {
    io.out(USAGE);
    return true;
  }

  return false;
}

export async function main(argv: string[], io: Io, env: Env): Promise<number> {
  try {
    // `sudo` takes the command after `--` as it is, so it reads its own arguments. It needs no login and no hub.
    if (argv[0] === "sudo") return await sudoCommand(argv.slice(1), processSudoDeps(env.environ ?? process.env, io));

    const { command, flags } = parseCli(argv);

    if (printInfo(command, flags, io)) return 0;

    const [name, ...args] = command;

    if (!isKnownCommand(name)) throw new ExitError(`unknown command "${command.join(" ")}". Run "claude-rc --help"`, 1);
    return await dispatch({ name, args, flags, io, env });
  } catch (error) {
    return reportExit(error, io);
  }
}

if (import.meta.main) {
  // eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
  process.exit(
    await main(
      process.argv.slice(2),
      {
        out: (line) => {
          console.log(line);
        },
        err: (line) => {
          console.error(line);
        },
      },
      terminalEnv(),
    ),
  );
}
