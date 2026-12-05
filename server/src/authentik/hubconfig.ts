import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppsResult } from "./apps";
import type { Settings } from "./settings";
import type { SudoResult } from "./sudo";

interface Entry {
  table: string;
  key: string;
  value: string;
}

/** The name of the file with the client secret of the sudo application, next to `config.toml`. */
export const SUDO_SECRET_FILE = "sudo-client.secret";

/** The hub settings that must agree with authentik. A secret is never one of them: only the name of its file. */
function entries(appsResult: AppsResult, settings: Settings, sudo?: SudoResult): Entry[] {
  const entry: Entry[] = [
    { table: "user_auth", key: "role_claim", value: settings.claim },
    { table: "user_auth", key: "role_scope", value: settings.scope },
    { table: "user_auth.oidc", key: "issuer", value: appsResult.issuer },
    ...(appsResult.webClientId ? [{ table: "user_auth.oidc", key: "client_id", value: appsResult.webClientId }] : []),
    { table: "user_auth.oidc", key: "client_secret_file", value: "oidc-client.secret" },
    { table: "cli_auth.oidc", key: "issuer", value: appsResult.cliIssuer },
    ...(appsResult.cliClientId ? [{ table: "cli_auth.oidc", key: "client_id", value: appsResult.cliClientId }] : []),
    { table: "cli_auth.oidc", key: "jwks_url", value: appsResult.cliJwksUrl },
    ...(sudo
      ? [
          { table: "sudo", key: "issuer", value: sudo.issuer },
          { table: "sudo", key: "client_id", value: sudo.clientId },
          { table: "sudo", key: "client_secret_file", value: SUDO_SECRET_FILE },
        ]
      : []),
  ];
  return entry;
}

const quote = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const isHeader = (line: string) => /^\s*\[\[?[^\]]+\]\]?\s*(#.*)?$/.test(line);

/** True when the line is the header `[table]`, with spaces or a comment after it. */
const isTable = (line: string, table: string) => {
  const match = /^\s*\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$/.exec(line);
  return !!match && match[1] === table;
};

/** A snippet to paste into the hub configuration. */
export function snippet(appsResult: AppsResult, settings: Settings, sudo?: SudoResult): string {
  const out: string[] = [];
  let table = "";

  for (const entry of entries(appsResult, settings, sudo)) {
    if (entry.table !== table) {
      if (out.length) out.push("");
      out.push(`[${entry.table}]`);
      table = entry.table;
    }

    out.push(`${entry.key} = ${quote(entry.value)}`);
  }

  return out.join("\n") + "\n";
}

export function writeSecret(path: string, secret: string, force: boolean): "written" | "kept" {
  if (existsSync(path) && !force) return "kept";
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return "written";
}

/** A value with its `undefined` case in the type. A regular expression group is `undefined` when it did not match. */
const widen = (value: string | undefined): string | undefined => value;

/** Reads a nested value by its keys, and gives `undefined` when a step is missing. */
const dig = (root: unknown, keys: string[]): unknown =>
  keys.reduce<unknown>(
    (total, key) => (typeof total === "object" && total !== null ? (total as Record<string, unknown>)[key] : undefined),
    root,
  );

const isPlaceholder = (value: string) => /example\.com|replace-with/.test(value);

/** The lines of one table: the line of its header, and the line after its last line. */
interface TableBounds {
  header: number;
  end: number;
}

function tableBounds(lines: string[], table: string): TableBounds | undefined {
  const header = lines.findIndex((line) => isTable(line, table));
  if (header < 0) return undefined;
  const next = lines.findIndex((line, position) => position > header && isHeader(line));
  return { header, end: next < 0 ? lines.length : next };
}

/** A line of a table that gives the key a value, and the parts of the line that the regular expression matched. */
interface LiveLine {
  position: number;
  match: RegExpExecArray;
}

function findLiveLine(lines: string[], bounds: TableBounds, key: string): LiveLine | undefined {
  const live = new RegExp(`^\\s*${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')(\\s*#.*)?\\s*$`);

  for (let position = bounds.header + 1; position < bounds.end; position++) {
    const match = live.exec(lines[position]);
    if (match) return { position, match };
  }

  return undefined;
}

/** The line of a table where the key is only a comment. */
function findCommentedLine(lines: string[], bounds: TableBounds, key: string): number | undefined {
  const commented = new RegExp(`^\\s*#\\s*${key}\\s*=`);

  for (let position = bounds.header + 1; position < bounds.end; position++)
    if (commented.test(lines[position])) return position;

  return undefined;
}

/** Sets the value of a line that holds the key. A real value of the operator stays, unless `force` is set. */
function setLiveValue(lines: string[], line: LiveLine, entry: Entry, force: boolean): "set" | "same" | "kept" {
  const { position, match } = line;
  const double = widen(match[1]);
  const have = double === undefined ? match[2] : double.replace(/\\(.)/g, "$1");
  if (have === entry.value) return "same";
  if (!isPlaceholder(have) && !force) return "kept";
  lines[position] = `${entry.key} = ${quote(entry.value)}${match[3] ? `  ${match[3].trim()}` : ""}`;
  return "set";
}

/** Puts the key at the end of the table, before the empty lines that end it. */
function insertKey(lines: string[], bounds: TableBounds, text: string): void {
  let at = bounds.end;
  while (at > bounds.header + 1 && lines[at - 1].trim() === "") at--;
  lines.splice(at, 0, text);
}

/** Sets one key in one table by line, so comments and other tables stay as they are. */
function setKey(lines: string[], entry: Entry, force: boolean): "set" | "same" | "kept" {
  const bounds = tableBounds(lines, entry.table);
  if (!bounds) return "kept";
  const live = findLiveLine(lines, bounds, entry.key);
  if (live) return setLiveValue(lines, live, entry, force);

  const text = `${entry.key} = ${quote(entry.value)}`;
  const commented = findCommentedLine(lines, bounds, entry.key);
  if (commented === undefined) insertKey(lines, bounds, text);
  else lines[commented] = text;
  return "set";
}

/** What the edit of the tables that exist did, and the entries that wait for a table that does not exist yet. */
interface EditOutcome {
  changed: string[];
  kept: string[];
  missing: Map<string, Entry[]>;
}

function editExistingTables(lines: string[], wanted: Entry[], force: boolean): EditOutcome {
  const outcome: EditOutcome = { changed: [], kept: [], missing: new Map() };

  for (const entry of wanted) {
    const name = `${entry.table}.${entry.key}`;

    if (!lines.some((line) => isTable(line, entry.table))) {
      outcome.missing.set(entry.table, [...(outcome.missing.get(entry.table) ?? []), entry]);
      continue;
    }

    const result = setKey(lines, entry, force);
    if (result === "set") outcome.changed.push(name);
    if (result === "kept") outcome.kept.push(name);
  }

  return outcome;
}

/** Adds each table that the file lacks, with its keys at the end. It returns the names of the keys that it added. */
function appendMissingTables(lines: string[], missing: Map<string, Entry[]>): string[] {
  const added: string[] = [];

  for (const [table, tableEntries] of missing) {
    lines.push("", `[${table}]`, ...tableEntries.map((entry) => `${entry.key} = ${quote(entry.value)}`));
    added.push(...tableEntries.map((entry) => `${table}.${entry.key}`));
  }

  return added;
}

/** What the hub settings are made of. */
export interface HubValues {
  apps: AppsResult;
  settings: Settings;
  sudo?: SudoResult;
}

/** Edits `config.toml` in `dir`. It keeps a backup. A key with a real value of the operator stays, unless `force` is set. */
export function writeHubConfig(
  dir: string,
  values: HubValues,
  force: boolean,
): { changed: string[]; kept: string[]; backup?: string } {
  const file = join(dir, "config.toml");
  if (!existsSync(file))
    throw new Error(`no config.toml in ${dir}. Run deploy/install-binary.sh first, or leave out --write-hub-config`);
  const original = readFileSync(file, "utf8");
  const lines = original.replace(/\n$/, "").split("\n");
  const wanted = entries(values.apps, values.settings, values.sudo);
  const { changed, kept, missing } = editExistingTables(lines, wanted, force);
  changed.push(...appendMissingTables(lines, missing));

  if (changed.length === 0) return { changed, kept };
  const next = lines.join("\n") + "\n";
  // The editor works by line. Parse the result, so that a form it cannot follow never reaches the file.
  const wrong = verify(next, wanted, force, kept);
  if (wrong)
    throw new Error(
      `could not edit ${file} safely (${wrong}). Edit it by hand with the printed settings. Nothing was written`,
    );
  const backup = `${file}.bak`;
  copyFileSync(file, backup);
  writeFileSync(file, next);
  return { changed, kept, backup };
}

/** A reason, when the edited text does not parse or does not hold the wanted values. */
function verify(text: string, wanted: Entry[], force: boolean, kept: string[]): string | undefined {
  let doc: unknown;

  try {
    doc = Bun.TOML.parse(text);
  } catch (error) {
    return `the result is not valid TOML: ${(error as Error).message}`;
  }

  for (const entry of wanted) {
    if (kept.includes(`${entry.table}.${entry.key}`) && !force) continue;
    const got = dig(doc, [...entry.table.split("."), entry.key]);
    if (got !== entry.value) return `${entry.table}.${entry.key} would not have the wanted value`;
  }

  return undefined;
}
