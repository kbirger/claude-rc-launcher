import { existsSync, realpathSync } from "node:fs";
import { PathRules } from "../../shared/PathRules";
import type { ClientLookup } from "../../updates";

/** The Windows registry key and value that hold the path of the client. */
export const WIN_REG_KEY = "HKLM\\SOFTWARE\\claude-rc";
export const WIN_REG_VALUE = "Client";

const CLIENT = "claude-rc";
const win = PathRules.for("win32");

export type RegQueryResult =
  { status: "ok"; data: string } | { status: "missing" } | { status: "error"; message: string };

type Spawn = (
  args: string[],
  opts: { timeout: number },
) => { exitCode: number | null; stdout: { toString(): string }; stderr: { toString(): string } };

/**
 * Reads the output of `reg query <key> /v <value>`: the line `    Client    REG_SZ    <path>` gives the path (it may
 * hold spaces). Exit 1 with nothing on stdout and no error text (or the "unable to find" text) means the key or value does not exist. Anything else is an error.
 */
export function parseRegQuery(
  code: number | null | undefined,
  stdout: string,
  stderr: string,
  value: string,
): RegQueryResult {
  if (isMissing(code, stdout, stderr)) return { status: "missing" };
  if (code !== 0) return { status: "error", message: regFailure(code, stderr) };

  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_SZ\s+(.*)$/.exec(line);
    if (match?.[1].toLowerCase() === value.toLowerCase()) return { status: "ok", data: match[2].trim() };
  }

  return { status: "error", message: `no ${value} string value in the reg.exe output` };
}

/**
 * reg.exe also exits 1 with empty stdout for access denied and other failures: only its "unable to find" message
 * (or no message at all) means missing.
 */
function isMissing(code: number | null | undefined, stdout: string, stderr: string): boolean {
  const noMessage = stderr.trim() === "" || /unable to find/i.test(stderr);
  return code === 1 && stdout.trim() === "" && noMessage;
}

/** The text for a reg.exe that failed: how it ended, and its error text when it has one. */
function regFailure(code: number | null | undefined, stderr: string): string {
  const how = code === null || code === undefined ? "did not finish (timeout or signal)" : `exit ${code}`;
  return `reg.exe ${how}${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
}

/** A `regQuery` that runs `%SystemRoot%\System32\reg.exe` (no shell) and reads the 64-bit registry view. */
export function makeRegQuery(
  env: Record<string, string | undefined>,
  spawn?: Spawn,
): (key: string, value: string) => RegQueryResult {
  const systemRoot = env.SystemRoot;
  const exe = win.join(
    systemRoot === undefined || systemRoot === "" ? "C:\\Windows" : systemRoot,
    "System32",
    "reg.exe",
  );
  const go: Spawn =
    spawn ??
    ((args, opts) =>
      Bun.spawnSync(args, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: opts.timeout,
        killSignal: "SIGKILL",
      }));

  return (key, value) => {
    try {
      const harness = go([exe, "query", key, "/v", value, "/reg:64"], { timeout: 2000 });
      return parseRegQuery(harness.exitCode, harness.stdout.toString(), harness.stderr.toString(), value);
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  };
}

const logged = new Set<string>();

/** Forgets which lines were logged (tests). */
export function resetWindowsRegistryLog(): void {
  logged.clear();
}

/** Whether `entry` is an acceptable client path: a local drive path, no control characters, no `..`, named claude-rc.exe. */
function validEntry(entry: string): boolean {
  if (!entry || /[^\P{Cc}\u007f-\u009f]/u.test(entry)) return false;
  // a local drive path only, no UNC, device, rooted or drive-relative path
  if (!/^[A-Za-z]:[\\/]/.test(entry)) return false;
  if (/[\\/]$/.test(entry)) return false;
  if (win.split(entry).includes("..")) return false;
  return win.basename(entry).toLowerCase() === `${CLIENT}.exe`;
}

/**
 * The client path in the registry value HKLM\SOFTWARE\claude-rc, Client, as a list of zero or one path. A problem is
 * logged once per process for the same message. Never throws.
 */
export function readWindowsRegistered(
  regQuery: (key: string, value: string) => RegQueryResult,
  log: (line: string) => void = () => {},
): string[] {
  const where = `${WIN_REG_KEY}\\${WIN_REG_VALUE}`;

  const say = (line: string) => {
    if (logged.has(line)) return; // the node reads the value often: log each problem once
    logged.add(line);

    try {
      log(line);
    } catch {
      // a broken logger must not break the reader
    }
  };

  try {
    const result = regQuery(WIN_REG_KEY, WIN_REG_VALUE);
    if (result.status === "missing") return [];

    if (result.status === "error") {
      say(`client registry ${where} ignored: ${result.message}`);
      return [];
    }

    if (typeof result.data !== "string") {
      say(`client registry ${where} ignored: it is not text`);
      return [];
    }

    const trimmed = result.data.trim();
    if (validEntry(trimmed)) return [trimmed];
    say(`client registry ${where} ignored: the value is not a local path to claude-rc.exe`);
    return [];
  } catch (error) {
    say(`client registry ${where} ignored: cannot read it (${(error as Error).message})`);
    return [];
  }
}

/**
 * The client copies on this machine: the registered ones first, then `claude-rc.exe` in the first directory of
 * `pathEnv` (split on `;`) that has one, then the two default places in Program Files. Each entry is a real path, and
 * each real file is listed once, without regard to case. A Windows client is trusted, so no registered entry is dropped.
 */
export function findWindowsClients(input: {
  pathEnv: string;
  programFiles?: string;
  registered: string[];
  exists(path: string): boolean;
  realpath(path: string): string;
}): string[] {
  const candidates = input.registered.filter((item) => input.exists(item));

  const onPath = input.pathEnv
    .split(";")
    .map((part) =>
      part
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .trim(),
    )
    .filter((item) => item !== "")
    .map((item) => win.join(item, `${CLIENT}.exe`))
    .find((item) => input.exists(item));
  if (onPath) candidates.push(onPath);

  if (input.programFiles) {
    for (const item of [
      win.join(input.programFiles, CLIENT, "bin", `${CLIENT}.exe`),
      win.join(input.programFiles, CLIENT, `${CLIENT}.exe`),
    ]) {
      if (input.exists(item)) candidates.push(item);
    }
  }

  return uniqueRealPaths(candidates, (item) => input.realpath(item));
}

/** The real path of each candidate, once, without regard to case. A candidate with no real path is left out. */
function uniqueRealPaths(candidates: string[], realpath: (path: string) => string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    let real: string;

    try {
      real = realpath(candidate);
    } catch {
      continue;
    }

    const key = win.fold(real);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(real);
  }

  return found;
}

/** The client lookup of this Windows machine: the registry value first, then PATH and Program Files. */
export function windowsClientLookup(env: Record<string, string | undefined> = process.env): ClientLookup {
  const regQuery = makeRegQuery(env);
  return () =>
    findWindowsClients({
      pathEnv: env.PATH ?? env.Path ?? "",
      programFiles: env.ProgramFiles,
      registered: readWindowsRegistered(regQuery, console.warn),
      exists: (file) => existsSync(file),
      realpath: (file) => realpathSync(file),
    });
}
