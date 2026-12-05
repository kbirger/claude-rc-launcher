// What a process is called in the process tree. A command line can hold secrets, and this file decides
// what of it leaves the node. It fails closed: what it does not know gives no target.

const LENGTH = 80;

/** The subcommands that can come next, each with the ones that can follow it. */
type Words = Map<string, Words>;

interface Launcher {
  /** Options without a value. */
  flags?: string[];
  /** Options whose next argument is their value. */
  values?: string[];
  /** Subcommands that stand before the target. */
  words?: Words;
  /** An option after which the next argument is the target. */
  targetOption?: RegExp;
  anyCase?: boolean;
  /** A plain argument is code, not a target. */
  optionOnly?: boolean;
  /** It runs npm and npx as a script. The rules of that script then apply. */
  runsNpm?: boolean;
}

function words(...names: string[]): Words {
  return new Map(names.map((name): [string, Words] => [name, new Map<string, Words>()]));
}

const PYTHON: Launcher = { flags: ["-u", "-q"], targetOption: /^-[bBdEhiIOPqsSuv]*m$/ };
const POWERSHELL: Launcher = {
  flags: ["-noprofile", "-nop", "-nologo", "-noninteractive"],
  values: ["-executionpolicy", "-ep"],
  targetOption: /^-(f|file)$/i,
  anyCase: true,
};
/** Windows PowerShell 5.1 takes a plain argument as a command. */
const WINDOWS_POWERSHELL: Launcher = { ...POWERSHELL, optionOnly: true };
const UVX: Launcher = { flags: ["-q"], values: ["-p", "--python", "--from", "--with"] };
const UV: Launcher = {
  ...UVX,
  words: new Map([
    ["run", words()],
    ["tool", words("run", "uvx")],
  ]),
};
const NPM: Launcher = { flags: ["-y", "--yes", "-q"], words: words("exec", "x", "run") };
const NPX: Launcher = { flags: ["-y", "--yes", "-q"], values: ["-p", "--package"] };

/** The programs that have a target. */
const LAUNCHERS = new Map<string, Launcher>([
  ["node", { runsNpm: true }],
  ["bun", { words: words("run", "x") }],
  ["bunx", {}],
  ["deno", { words: words("run") }],
  ["npm", NPM],
  ["npx", NPX],
  ["python", PYTHON],
  ["python3", PYTHON],
  ["uv", UV],
  ["uvx", UVX],
  ["sh", {}],
  ["bash", {}],
  ["pwsh", POWERSHELL],
  ["powershell", WINDOWS_POWERSHELL],
]);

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

function valueStep(values: readonly string[], option: string, next: string): number | undefined {
  // A value that looks like an option means that the lists do not fit this command line.
  if (values.includes(option)) return next.startsWith("-") ? undefined : 2;
  // "--name=value" holds its own value.
  const [key] = option.split("=");
  return key !== option && values.includes(key) ? 1 : undefined;
}

/** An option that is not in the lists can take any value, so it ends the search. */
function optionStep(launcher: Launcher, word: string, next: string): number | undefined {
  const option = launcher.anyCase ? word.toLowerCase() : word;
  return launcher.flags?.includes(option) ? 1 : valueStep(launcher.values ?? [], option, next);
}

/** Where the search is: the rules that apply and the subcommands that can come next. */
interface Place {
  launcher: Launcher;
  words?: Words;
}

/** The place after a subcommand or the npm script. Undefined: the word is neither. */
function placeAfter({ launcher, words }: Place, word: string): Place | undefined {
  const script = launcher.runsNpm ? NPM_SCRIPT.exec(word) : null;
  const run = script ? LAUNCHERS.get(script[1]) : undefined;
  if (run) return { launcher: run, words: run.words };
  const following = words?.get(word);
  return following ? { launcher, words: following } : undefined;
}

/** One move of the search: pass over `width` arguments. A width of 0 means that the word is the target. */
interface Move {
  width: number;
  place: Place;
}

/** Undefined: there is no target. */
function moveFrom(place: Place, word: string, next: string): Move | undefined {
  if (word.startsWith("-")) {
    const width = optionStep(place.launcher, word, next);
    return width === undefined ? undefined : { width, place };
  }

  const following = placeAfter(place, word);
  if (following) return { width: 1, place: following };
  return place.launcher.optionOnly ? undefined : { width: 0, place };
}

/** The first argument that can be the target. */
function candidateOf(place: Place, args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined;
  const [word] = args;
  const next = args.at(1);
  if (place.launcher.targetOption?.test(word)) return next;
  const move = moveFrom(place, word, next ?? "");
  if (!move) return undefined;
  return move.width === 0 ? word : candidateOf(move.place, args.slice(move.width));
}

/** What the program launched, as its arguments give it. Only a launcher has one. */
function launched(name: string, args: readonly string[]): string | undefined {
  const launcher = LAUNCHERS.get(name);
  return launcher && candidateOf({ launcher, words: launcher.words }, args);
}

/** Scheme, host and file name. The rest of a path can be a token, as in a webhook address. */
function cleanUrl(text: string): string | undefined {
  try {
    const url = new URL(text);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    const last = parts.at(-1) ?? "";
    return `${url.protocol}//${url.host}${FILE_NAME.test(last) ? `/${last}` : ""}`;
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
  // Text with spaces can be a command. A script path with spaces has no target for this reason.
  if (/\s/.test(candidate)) return undefined;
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
  const candidate = launched(launcher, parts.slice(1));
  const target = candidate === undefined ? undefined : shapeOf(candidate);
  return target ? { name, target } : { name };
}
