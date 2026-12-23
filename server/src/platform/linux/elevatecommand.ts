import { createInterface } from "node:readline/promises";
import type { ElevateInstaller, ElevateInstallOptions, ElevateStatus } from "../../sudo";
import { ElevateInstallFlags, UsageError } from "./ElevateInstallFlags";

// The `install`, `remove` and `status` words of the sudo node files, as a command: `claude-rc-launcher elevate` on a
// node. Exit codes: 0 done, 1 an error (or a status that is not ok), 2 a wrong word or a wrong flag.

const WORDS = ["install", "remove", "status"] as const;
type Word = (typeof WORDS)[number];
const USAGE = "usage: claude-rc-launcher elevate install|remove|status";
const INSTALL_USAGE =
  "usage: claude-rc-launcher elevate install --user <name>... " +
  "[--issuer <url> --client-id <id> --approver <name>... [--key-fingerprint <hex> | --key-file <path>]] " +
  "[--device-key <file> [--device-fingerprint <hex>] [--device-name <text>] [--device-approver <name>]]... " +
  "[--node-name <n>] [--runas <user>...] [--service-user <name>] [--helper <file>] [--interactive] [--fix-sudoers] " +
  "(at least one signer: the authentik group or one --device-key)";

export interface ElevateCommandDeps {
  installer: ElevateInstaller;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Asks one question of `--interactive`. */
  ask: (question: string) => Promise<string>;
  platform: NodeJS.Platform;
}

const isWord = (word: string | undefined): word is Word => WORDS.includes(word as Word);

/** Reads the flags of `install`. A flag that is wrong, repeated (when it is not a list) or without a value is a usage error. */
export function parseElevateInstall(args: string[]): ElevateInstallOptions {
  return ElevateInstallFlags.parse(args);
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
    return reportFailure(error, word, err);
  }
}

/** Prints why a word failed and gives its exit code. */
function reportFailure(error: unknown, word: Word, err: ElevateCommandDeps["err"]): number {
  if (error instanceof UsageError) {
    err(error.message);
    err(word === "install" ? INSTALL_USAGE : USAGE);
    return 2;
  }

  err(error instanceof Error ? error.message : String(error));
  return 1;
}

/**
 * The entry of `claude-rc-launcher elevate`: runs the word in `argv` and gives the exit code. The caller gives the
 * installer. Each other missing part of `deps` is the real one.
 */
export function elevateMain(
  argv: string[],
  deps: Partial<ElevateCommandDeps> & Pick<ElevateCommandDeps, "installer">,
): Promise<number> {
  return runElevateCommand(argv[0], argv.slice(1), {
    installer: deps.installer,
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
  for (const file of result.files) deps.out(fileLine(file));
  for (const line of configLines(result)) deps.out(line);
  deps.out(`visudo -c: ${skippedNeedsRoot(result.visudo)}`);
  deps.out(`/etc/sudoers reads /etc/sudoers.d: ${skippedNeedsRoot(result.sudoersDir)}`);
  return result.ok ? 0 : 1;
}

/** The lines of `status` about elevate.json: the node name, the key ids, the device ids and the read error. */
function configLines(result: ElevateStatus): string[] {
  return [
    ...(result.node === undefined ? [] : [`node: ${result.node}`]),
    ...(result.keyIds ?? []).map((id) => `key id: ${id}`),
    ...(result.deviceIds ?? []).map((id) => `device id: ${id}`),
    ...(result.configError ? [result.configError] : []),
  ];
}

/** The line of `status` for one file: its mode and owner, with the expected mode and the wrong type when they differ. */
function fileLine(file: ElevateStatus["files"][number]): string {
  if (file.state === "missing") return `${file.path}: missing`;
  const wrong = file.state.mode === file.expected ? "" : ` (expected ${octal(file.expected)})`;
  const type = file.state.wrongType ? ` (${file.state.wrongType})` : "";
  return `${file.path}: mode ${octal(file.state.mode)}${wrong} owner ${file.state.owner}${type}`;
}

const skippedNeedsRoot = (check: string): string => (check === "skipped" ? "skipped (needs root)" : check);
