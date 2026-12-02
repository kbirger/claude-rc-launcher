import { createInterface } from "node:readline/promises";
import { ElevateInstaller } from "../../sudo";
import type { ElevateInstallOptions, ElevateStatus } from "../../sudo";
import { LinuxElevateMachine } from "./LinuxElevateMachine";

// The `install`, `remove` and `status` words of the sudo node files, as a command: `claude-rc-launcher elevate` on a
// node. Exit codes: 0 done, 1 an error (or a status that is not ok), 2 a wrong word or a wrong flag.

const WORDS = ["install", "remove", "status"] as const;
type Word = (typeof WORDS)[number];
const USAGE = "usage: claude-rc-launcher elevate install|remove|status";
const INSTALL_USAGE =
  "usage: claude-rc-launcher elevate install --issuer <url> --client-id <id> --user <name>... --approver <name>... " +
  "[--node-name <n>] [--runas <user>...] [--key-fingerprint <hex> | --key-file <path>] [--helper <file>] [--interactive] " +
  "[--fix-sudoers]";

export interface ElevateCommandDeps {
  installer: ElevateInstaller;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Asks one question of `--interactive`. */
  ask: (question: string) => Promise<string>;
  platform: NodeJS.Platform;
}

/** A wrong flag. The command exits with 2. */
class UsageError extends Error {}

const isWord = (word: string | undefined): word is Word => WORDS.includes(word as Word);

const VALUE_FLAGS = ["--issuer", "--client-id", "--node-name", "--key-fingerprint", "--key-file", "--helper"] as const;
const LIST_FLAGS = ["--user", "--approver", "--runas"] as const;

/** Reads the flags of `install`. A flag that is wrong, repeated (when it is not a list) or without a value is a usage error. */
export function parseElevateInstall(args: string[]): ElevateInstallOptions {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  let interactive = false;
  let fixSudoers = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.indexOf("=");
    const flag = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;

    if (flag === "--interactive" && flag === arg) {
      interactive = true;
      continue;
    }

    if (flag === "--fix-sudoers" && flag === arg) {
      fixSudoers = true;
      continue;
    }

    const isList = (LIST_FLAGS as readonly string[]).includes(flag);
    if (!isList && !(VALUE_FLAGS as readonly string[]).includes(flag)) throw new UsageError(`unknown argument ${arg}`);

    let value = arg.slice(equals + 1);

    if (flag === arg) {
      index += 1;
      if (index >= args.length) throw new UsageError(`${flag} needs a value`);
      value = args[index] ?? "";
    }

    if (isList) {
      lists.set(flag, [...(lists.get(flag) ?? []), value]);
    } else {
      if (values.has(flag)) throw new UsageError(`${flag} was given twice`);
      values.set(flag, value);
    }
  }

  const issuer = values.get("--issuer");
  const clientId = values.get("--client-id");
  const users = lists.get("--user") ?? [];
  const approvers = lists.get("--approver") ?? [];
  if (issuer === undefined) throw new UsageError("missing --issuer");
  if (clientId === undefined) throw new UsageError("missing --client-id");
  if (users.length === 0) throw new UsageError("missing --user");
  if (approvers.length === 0) throw new UsageError("missing --approver");
  const runAs = lists.get("--runas");
  const nodeName = values.get("--node-name");
  const keyFingerprint = values.get("--key-fingerprint");
  const keyFile = values.get("--key-file");
  const helperFile = values.get("--helper");

  return {
    issuer,
    clientId,
    users,
    approvers,
    interactive,
    ...(fixSudoers ? { fixSudoers } : {}),
    ...(runAs ? { runAs } : {}),
    ...(nodeName === undefined ? {} : { nodeName }),
    ...(keyFingerprint === undefined ? {} : { keyFingerprint }),
    ...(keyFile === undefined ? {} : { keyFile }),
    ...(helperFile === undefined ? {} : { helperFile }),
  };
}

/** Runs one word. */
export async function runElevateCommand(
  word: string | undefined,
  args: string[],
  deps: ElevateCommandDeps,
): Promise<number> {
  const { err } = deps;

  if (deps.platform !== "linux") {
    err("the sudo helper works on Linux only");
    return 1;
  }

  if (!isWord(word)) {
    err(USAGE);
    return 2;
  }

  try {
    if (word === "install") return await install(args, deps);
    if (word === "remove") return await remove(deps);
    return await status(deps);
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message);
      err(word === "install" ? INSTALL_USAGE : USAGE);
      return 2;
    }

    err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * The entry of `claude-rc-launcher elevate`: runs the word in `argv` and gives the exit code. Each missing part of
 * `deps` is the real one. A test gives a fake machine, so it never touches /etc, /usr/local or the real visudo.
 */
export function elevateMain(argv: string[], deps: Partial<ElevateCommandDeps> = {}): Promise<number> {
  return runElevateCommand(argv[0], argv.slice(1), {
    installer: deps.installer ?? new ElevateInstaller(new LinuxElevateMachine()),
    out:
      deps.out ??
      ((line) => {
        console.log(line);
      }),
    err:
      deps.err ??
      ((line) => {
        console.error(line);
      }),
    ask: deps.ask ?? askOnTerminal,
    platform: deps.platform ?? process.platform,
  });
}

async function askOnTerminal(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error("--interactive needs a terminal: pass --key-fingerprint (and --fix-sudoers if needed) instead");
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

const octal = (mode: number): string => mode.toString(8).padStart(3, "0");

async function install(args: string[], deps: ElevateCommandDeps): Promise<number> {
  const options = parseElevateInstall(args);
  const files = await deps.installer.install(options, { out: deps.out, ask: deps.ask });
  for (const file of files) deps.out(`installed ${file.path} (mode ${octal(file.mode)})`);
  return 0;
}

async function remove(deps: ElevateCommandDeps): Promise<number> {
  const { removed, kept } = await deps.installer.remove();
  if (removed.length === 0) deps.out("nothing to remove");
  for (const path of removed) deps.out(`removed ${path}`);

  for (const path of kept) {
    deps.out(`kept ${path}: it holds no secret, and it keeps the used numbers so that a used ticket cannot run again`);
  }

  return 0;
}

async function status(deps: ElevateCommandDeps): Promise<number> {
  const result: ElevateStatus = await deps.installer.status();

  for (const file of result.files) {
    if (file.state === "missing") {
      deps.out(`${file.path}: missing`);
      continue;
    }

    const wrong = file.state.mode === file.expected ? "" : ` (expected ${octal(file.expected)})`;
    const type = file.state.wrongType ? ` (${file.state.wrongType})` : "";
    deps.out(`${file.path}: mode ${octal(file.state.mode)}${wrong} owner ${file.state.owner}${type}`);
  }

  if (result.node !== undefined) deps.out(`node: ${result.node}`);
  for (const id of result.keyIds ?? []) deps.out(`key id: ${id}`);
  if (result.configError) deps.out(result.configError);
  deps.out(`visudo -c: ${result.visudo === "skipped" ? "skipped (needs root)" : result.visudo}`);
  deps.out(
    `/etc/sudoers reads /etc/sudoers.d: ${result.sudoersDir === "skipped" ? "skipped (needs root)" : result.sudoersDir}`,
  );
  return result.ok ? 0 : 1;
}
