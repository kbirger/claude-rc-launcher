// What a process is called in the process tree. A command line can hold secrets, and this file decides
// what of it leaves the node. It fails closed: what it does not know gives no target.

const LENGTH = 80;

interface Launcher {
  /** Options without a value. */
  flags?: string[];
  /** Options whose next argument is their value. */
  values?: string[];
  /** Subcommands that stand before the target. */
  words?: string[];
  /** An option after which the next argument is the target. */
  targetOption?: RegExp;
  anyCase?: boolean;
}

const PYTHON: Launcher = { flags: ["-u", "-q"], targetOption: /^-[bBdEhiIOPqsSuv]*m$/ };
const POWERSHELL: Launcher = {
  flags: ["-noprofile", "-nop", "-nologo", "-noninteractive"],
  values: ["-executionpolicy", "-ep"],
  targetOption: /^-(f|file)$/i,
  anyCase: true,
};
const UV: Launcher = {
  flags: ["-q"],
  values: ["-p", "--python", "--from", "--with"],
  words: ["run", "tool", "uvx"],
};
const NPM: Launcher = { flags: ["-y", "--yes", "-q"], words: ["exec", "x", "run"] };
const NPX: Launcher = { flags: ["-y", "--yes", "-q"], values: ["-p", "--package"] };

/** The programs that have a target. */
const LAUNCHERS = new Map<string, Launcher>([
  ["node", {}],
  ["bun", { words: ["run", "x"] }],
  ["bunx", {}],
  ["deno", { words: ["run"] }],
  ["npm", NPM],
  ["npx", NPX],
  ["python", PYTHON],
  ["python3", PYTHON],
  ["uv", UV],
  ["uvx", UV],
  ["sh", {}],
  ["bash", {}],
  ["pwsh", POWERSHELL],
  ["powershell", POWERSHELL],
]);

/** node runs npm and npx as a script. The rules of that script apply to what follows it. */
const NPM_SCRIPT = /npm\/bin\/(np[mx])-cli\.js$/;
const URL_START = /^[a-z][a-z0-9+.-]*:\/\//i;
const DRIVE = /^[a-z]:\//i;
const FILE_NAME = /^[\w.+~-]*\.[a-z][a-z0-9]{0,4}$/i;
/** A package with an optional scope and version, a pinned name, or at most the end of a path. */
const SAFE_TARGET =
  /^(@[\w.+~-]+\/[\w.+~-]+(@[\w.+~^-]+)?|[\w.+~-]+(@[\w.+~^-]+|==\d[\w.+~-]*)?|\/?[\w.+~-]*\/[\w.+~-]+)$/;

/** The arguments without the empty ones, with "/" as the only path separator and an npm title split. */
function normalize(argv: readonly string[]): string[] {
  const parts = argv.filter((part) => part !== "").map((part) => part.replaceAll("\\", "/"));
  const title = parts.at(0);
  return title?.startsWith("npm ") ? title.split(" ").filter((part) => part !== "") : parts;
}

function nameOf(comm: string, parts: readonly string[]): string {
  const first = parts.at(0) ?? "";
  // A single argument can be a title that the process wrote, with anything after the program.
  const program = parts.length === 1 ? first.split(/\s/)[0] : first;
  if (program.includes("/claude/versions/")) return "claude";
  const file = program.split("/").pop() ?? "";
  const name = file.replace(/\.exe$/i, "").split(/\s/)[0];
  return (/^$|[@=]/.test(name) ? comm : name).slice(0, LENGTH);
}

function valueStep(values: readonly string[], option: string): number | undefined {
  if (values.includes(option)) return 2;
  // "--name=value" holds its own value.
  const [key] = option.split("=");
  return key !== option && values.includes(key) ? 1 : undefined;
}

/** An option that is not in the lists can take any value, so it ends the search. */
function optionStep(launcher: Launcher, word: string): number | undefined {
  const option = launcher.anyCase ? word.toLowerCase() : word;
  return launcher.flags?.includes(option) ? 1 : valueStep(launcher.values ?? [], option);
}

/** How many arguments to pass over. 0: this word is the target. Undefined: there is no target. */
function stepOf(launcher: Launcher, word: string): number | undefined {
  if (word.startsWith("-")) return optionStep(launcher, word);
  return launcher.words?.includes(word) || NPM_SCRIPT.test(word) ? 1 : 0;
}

/** The rules for what follows this word. */
function launcherAfter(name: string, launcher: Launcher, word: string): Launcher | undefined {
  const script = name === "node" ? NPM_SCRIPT.exec(word) : null;
  return script ? LAUNCHERS.get(script[1]) : launcher;
}

/** The first argument that can be the target. */
function candidateOf(name: string, args: readonly string[]): string | undefined {
  let launcher = LAUNCHERS.get(name);
  let index = 0;

  while (launcher && index < args.length) {
    const word = args[index];
    if (launcher.targetOption?.test(word)) return args.at(index + 1);
    const step = stepOf(launcher, word);
    if (step === 0) return word;
    if (step === undefined) return undefined;
    launcher = launcherAfter(name, launcher, word);
    index += step;
  }

  return undefined;
}

/** Scheme, host and file name. The rest of a path can be a token, as in a webhook address. */
function cleanUrl(text: string): string | undefined {
  try {
    const url = new URL(text);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    const last = parts.at(-1) ?? "";
    const keep = parts.length === 1 ? /^[\w.+~-]+$/.test(last) : FILE_NAME.test(last);
    return `${url.protocol}//${url.host}${keep ? `/${last}` : ""}`;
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
  if (URL_START.test(candidate)) return cleanUrl(candidate)?.slice(0, LENGTH);
  // Shortening a path must not hide that the text was an address or a key with a value.
  if (/[:#?]/.test(candidate.replace(DRIVE, ""))) return undefined;
  const shaped = shortPath(candidate);
  return SAFE_TARGET.test(shaped) ? shaped.slice(0, LENGTH) : undefined;
}

/** The name of a process and, for a launcher such as node or uv, what it launched. */
export function labelOf(comm: string, argv: readonly string[]): { name: string; target?: string } {
  const parts = normalize(argv);
  const name = nameOf(comm, parts);
  const launcher = name.toLowerCase().replace(/^python3\.\d+$/, "python3");
  const candidate = candidateOf(launcher, parts.slice(1));
  const target = candidate === undefined ? undefined : shapeOf(candidate);
  return target ? { name, target } : { name };
}
