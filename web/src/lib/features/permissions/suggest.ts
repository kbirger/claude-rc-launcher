import type { BlockedCall } from "./api";

export type Suggestion = { raw: string; label: string; broad: boolean; note?: string };

const TWO_WORD = new Set(["git", "npm", "bun", "docker", "kubectl"]);
const FILE_TOOLS = new Set(["Edit", "Write", "Read", "NotebookEdit"]);
// Commands that run other commands or arbitrary code: a prefix rule on them would allow anything.
const NO_PREFIX = new Set([
  "sudo",
  "doas",
  "su",
  "env",
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "eval",
  "exec",
  "source",
  ".",
  "xargs",
  "nohup",
  "time",
  "timeout",
  "nice",
  "ionice",
  "watch",
  "command",
  "builtin",
  "setsid",
  "stdbuf",
  "ssh",
  "python",
  "python3",
  "node",
  "deno",
  "perl",
  "ruby",
  "php",
  "lua",
  "awk",
  "find",
  "script",
  // Shell keywords: the rest of the line is a command, or part of a block.
  "for",
  "while",
  "until",
  "if",
  "case",
  "do",
  "then",
  "done",
  "fi",
  "esac",
  "select",
  "function",
  // Runners: they start any program.
  "npx",
  "bunx",
  "uvx",
  "pipx",
  "pnpm",
  "yarn",
  "tsx",
  "make",
  "parallel",
  "tmux",
  "screen",
  "systemd-run",
  "flock",
  "strace",
  "gdb",
  "chroot",
  "busybox",
  // Other shells.
  "pwsh",
  "powershell",
  "csh",
  "tcsh",
]);

/** The command name for the denylist: the basename of the first word, without a trailing version (`python3.12` is `python`). */
const commandName = (word: string): string => {
  const base = word.slice(word.lastIndexOf("/") + 1);
  return base.replace(/[\d.]+$/, "") || base;
};

const noPrefix = (word: string): boolean =>
  NO_PREFIX.has(word) || NO_PREFIX.has(commandName(word)) || /^[{}(]/.test(word);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const UNSPLITTABLE = /\$\(|`|<\(|>\(|^\(/;

const withStar = (raw: string, label: string, broad = false): Suggestion =>
  raw.includes("*")
    ? { raw, label, broad: true, note: "Contains *, which matches more than this exact text." }
    : { raw, label, broad };
// Newline is allowed (it separates commands); any other control character is not. `[^\P{Cc}…]` reads as: a control character
// (\p{Cc}) that is not newline and not one of the C1 controls (U+0080 to U+009F).
const CONTROL = /[^\P{Cc}\n\u0080-\u009f]/u;

type Quote = "'" | '"';
const isQuote = (char: string): char is Quote => char === "'" || char === '"';
const isCommandEnd = (char: string): boolean => char === "\n" || char === ";" || char === "|";

/** Reads a shell command one character at a time and cuts it at && || ; | & and newline outside quotes. */
class CommandSplitter {
  readonly #command: string;
  readonly #parts: string[] = [];
  #current = "";
  #quote: Quote | null = null;
  #index = 0;

  constructor(command: string) {
    this.#command = command;
  }

  split(): string[] {
    for (; this.#index < this.#command.length; this.#index++) this.#read(this.#command[this.#index]!);
    this.#flush();
    return this.#parts;
  }

  #read(char: string) {
    if (this.#quote) this.#readQuoted(char);
    else this.#readPlain(char);
  }

  // Inside quotes nothing separates. A backslash escapes the next character in double quotes only.
  #readQuoted(char: string) {
    this.#current += char;
    if (char === "\\" && this.#quote === '"' && this.#hasNext()) this.#current += this.#command[++this.#index];
    else if (char === this.#quote) this.#quote = null;
  }

  #readPlain(char: string) {
    if (char === "\\" && this.#hasNext()) this.#current += char + this.#command[++this.#index];
    else if (isQuote(char)) this.#openQuote(char);
    else if (isCommandEnd(char)) this.#endCommand(char);
    else if (char === "&") this.#readAmpersand();
    else this.#current += char;
  }

  #openQuote(quote: Quote) {
    this.#quote = quote;
    this.#current += quote;
  }

  #endCommand(char: string) {
    this.#flush();
    if (char === "|" && this.#command[this.#index + 1] === "|") this.#index++;
  }

  // `2>&1`, `>&2` and `&>file` are redirections, not separators.
  #readAmpersand() {
    const redirect = /[<>]/.test(this.#command[this.#index - 1] ?? "") || this.#command[this.#index + 1] === ">";

    if (redirect) {
      this.#current += "&";
      return;
    }

    this.#flush();
    if (this.#command[this.#index + 1] === "&") this.#index++;
  }

  #hasNext(): boolean {
    return this.#index + 1 < this.#command.length;
  }

  #flush() {
    if (this.#current.trim()) this.#parts.push(this.#current.trim());
    this.#current = "";
  }
}

/** Splits a shell command on && || ; | & and newline outside quotes. Honors backslash escapes. */
const splitCommand = (command: string): string[] => new CommandSplitter(command).split();

/** The commands of a shell command line, for matching. A line that cannot be split safely is one command. Empty for control characters. */
export function bashParts(command: string): string[] {
  if (CONTROL.test(command)) return [];
  const whole = command.trim();
  if (!whole) return [];
  return UNSPLITTABLE.test(whole) ? [whole] : splitCommand(command);
}

const exactRule = (command: string): Suggestion => withStar(`Bash(${command})`, `Exactly: ${command}`);

/** A first word after which a prefix rule would allow too much. */
const refusesPrefix = (first: string) => noPrefix(first) || ENV_ASSIGNMENT.test(first);

/** The rule for the first words of one command (`git status *`), or nothing when a prefix rule would allow too much. */
function prefixRule(part: string): Suggestion | undefined {
  const words = part.split(/\s+/);
  const first = words[0]!;
  if (refusesPrefix(first)) return undefined;
  const wordCount = TWO_WORD.has(first) && words.length > 1 ? 2 : 1;
  if (wordCount === 2 && words[1]!.startsWith("-")) return undefined;
  if (words.length <= wordCount) return undefined;
  const prefix = words.slice(0, wordCount).join(" ");
  return { raw: `Bash(${prefix} *)`, label: `Any ${prefix} command`, broad: true };
}

/** The exact rule of a command, and its prefix rule when it has one. */
function partRules(part: string): Suggestion[] {
  const prefix = prefixRule(part);
  return prefix ? [exactRule(part), prefix] : [exactRule(part)];
}

/** Each rule once, in the order that they came. */
function withoutRepeats(rules: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return rules.filter((rule) => {
    if (seen.has(rule.raw)) return false;
    seen.add(rule.raw);
    return true;
  });
}

function bashSuggestions(command: string): Suggestion[] {
  if (CONTROL.test(command)) return [];
  const whole = command.trim();
  if (!whole) return [];
  // Substitution, backticks and subshells cannot be split safely: one exact rule for the whole command.
  if (UNSPLITTABLE.test(whole)) return [exactRule(whole)];
  return withoutRepeats(splitCommand(command).flatMap(partRules));
}

const bare = (tool: string): Suggestion[] => [{ raw: tool, label: `Every use of ${tool}`, broad: true }];

/** The path of a file call, when it can be part of a rule. */
function usablePath({ tool, input }: BlockedCall): string | undefined {
  const path = tool === "NotebookEdit" ? (input.notebook_path ?? input.file_path) : input.file_path;
  // No control character at all, newline included: a rule is one line of text.
  if (typeof path !== "string" || !path || /[^\P{Cc}\u0080-\u009f]/u.test(path)) return undefined;
  return path;
}

function fileSuggestions(call: BlockedCall): Suggestion[] {
  // A bare Edit, Write or Read allows every path, so without a usable path there is no suggestion.
  const path = usablePath(call);
  if (path === undefined) return [];
  // Claude Code reads `/path` as relative to the settings file's folder. An absolute path needs two slashes.
  const rulePath = path.startsWith("/") && !path.startsWith("//") ? `/${path}` : path;
  return [withStar(`${call.tool}(${rulePath})`, `Only ${path}`)];
}

function webFetchSuggestions(call: BlockedCall): Suggestion[] {
  try {
    const host = new URL(String(call.input.url)).hostname;
    return host ? [{ raw: `WebFetch(domain:${host})`, label: `Any page on ${host}`, broad: true }] : bare(call.tool);
  } catch {
    return bare(call.tool);
  }
}

/** Suggests allow rules for a blocked call from its tool and input only, never from the denial text. */
export function suggestRules(call: BlockedCall): Suggestion[] {
  const { tool, input } = call;
  if (tool === "Bash") return typeof input.command === "string" ? bashSuggestions(input.command) : [];
  if (FILE_TOOLS.has(tool)) return fileSuggestions(call);
  if (tool === "WebFetch") return webFetchSuggestions(call);
  return bare(tool);
}
