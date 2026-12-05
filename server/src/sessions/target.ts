// What a process is called in the process tree. A command line can hold secrets, and this file decides
// what of it leaves the node. When in doubt there is no target.

const TARGET_LENGTH = 80;

const SHELL_CODE = /^-[a-z]*c[a-z]*$/;
const SCRIPT_CODE = /^(-[a-z]*[ep][a-z]*|--eval|--print)(=|$)/;
const PYTHON_CODE = /^-[a-zA-Z]*c/;

/** PowerShell takes any start of a parameter name, in any case. */
const POWERSHELL_CODE = {
  test(option: string): boolean {
    const given = option.toLowerCase();
    return (
      given.length > 1 && (given === "-ec" || ["-command", "-encodedcommand"].some((full) => full.startsWith(given)))
    );
  },
};

/** The launchers that have a target, each with its options that take code. */
const INLINE_CODE = new Map<string, Pick<RegExp, "test"> | undefined>([
  ["node", SCRIPT_CODE],
  ["bun", SCRIPT_CODE],
  ["deno", SCRIPT_CODE],
  ["npm", undefined],
  ["npx", undefined],
  ["python", PYTHON_CODE],
  ["python3", PYTHON_CODE],
  ["uv", undefined],
  ["uvx", undefined],
  ["sh", SHELL_CODE],
  ["bash", SHELL_CODE],
  ["pwsh", POWERSHELL_CODE],
  ["powershell", POWERSHELL_CODE],
]);

const FLAGS = new Set(["-y", "--yes", "-u", "-q"]);
const SKIPPED_WORDS = new Set(["run", "exec", "x", "tool", "uvx"]);
const NPM_SCRIPT = /npm\/bin\/np[mx]-cli\.js$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?!=)/;
const URL_START = /^[a-z][a-z0-9+.-]*:\/\//i;
/** Where a process that wrote a title over its arguments starts to list options and values. */
const TITLE_VALUES = /\s+(?=-|\S*[=:@])/;

/** The arguments without the empty ones, with "/" as the only path separator and an npm title split. */
function normalize(argv: readonly string[]): string[] {
  const parts = argv.filter((part) => part !== "").map((part) => part.replaceAll("\\", "/"));
  const title = parts.at(0);
  return title?.startsWith("npm ") ? title.split(" ").filter((part) => part !== "") : parts;
}

function nameOf(comm: string, program: string | undefined): string {
  if (program?.includes("/claude/versions/")) return "claude";
  const path = program?.split(TITLE_VALUES)[0] ?? "";
  const last = (path.split("/").pop() ?? "").replace(/\.exe$/i, "");
  // A rewritten title can go on after the program with a value that is not marked as one.
  return last.split(/\s/)[0] || comm;
}

function launcherOf(name: string): string {
  return name.toLowerCase().replace(/^python3\.\d+$/, "python3");
}

/** True for an option after which the arguments cannot be read as a script or a package. */
function takesCode(launcher: string, option: string): boolean {
  return INLINE_CODE.get(launcher)?.test(option) ?? false;
}

/** How many arguments, from this option on, say nothing about the target. */
function optionWidth(option: string, next: string | undefined): number {
  if (FLAGS.has(option) || option.includes("=")) return 1;
  // An option is never the value of the option before it. It can be one that takes code.
  return next?.startsWith("-") ? 1 : 2;
}

/** How many arguments to pass over from this one on. 0 means that this one is the candidate. */
function stepOf(word: string, next: string | undefined): number {
  if (word.startsWith("-")) return optionWidth(word, next);
  return SKIPPED_WORDS.has(word) || NPM_SCRIPT.test(word) ? 1 : 0;
}

/** The first argument that can be the target. */
function candidateOf(launcher: string, args: readonly string[]): string | undefined {
  const isPython = launcher.startsWith("python");
  let index = 0;

  while (index < args.length) {
    const word = args[index];
    if (takesCode(launcher, word)) return undefined;
    if (isPython && word === "-m") return args.at(index + 1);
    const step = stepOf(word, args.at(index + 1));
    if (step === 0) return word;
    index += step;
  }

  return undefined;
}

function cleanUrl(text: string): string | undefined {
  try {
    const url = new URL(text);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // The raw text can hold a password, so it is not a fallback.
    return undefined;
  }
}

/** The package after the last "node_modules/", with its scope. */
function packageName(path: string): string {
  const [first, second] = path.split("/");
  return first.startsWith("@") && second ? `${first}/${second}` : first;
}

function shortPath(path: string): string {
  const program = /(?:node_modules\/\.bin|\/bin)\/([^/]+)$/.exec(path);
  if (program) return program[1];
  const parts = path.split("node_modules/");
  if (parts.length > 1) return packageName(parts[parts.length - 1]);
  return path.split("/").slice(-2).join("/");
}

function shapeOf(candidate: string): string | undefined {
  if (ASSIGNMENT.test(candidate)) return undefined;
  const shaped = URL_START.test(candidate) ? cleanUrl(candidate) : shortPath(candidate);
  return shaped?.slice(0, TARGET_LENGTH);
}

/** The name of a process and, for a launcher such as node or uv, what it launched. */
export function labelOf(comm: string, argv: readonly string[]): { name: string; target?: string } {
  const [program, ...args] = normalize(argv);
  const name = nameOf(comm, program);
  const launcher = launcherOf(name);
  const candidate = INLINE_CODE.has(launcher) ? candidateOf(launcher, args) : undefined;
  const target = candidate === undefined ? undefined : shapeOf(candidate);
  return target ? { name, target } : { name };
}
