import { PathRules } from "../shared/PathRules";

const POSIX = PathRules.for("posix");

/** Where the Linux installers record the claude-rc clients they put on this machine. Windows uses a registry value. */
export function registryPath(_platform?: string, _env?: Record<string, string | undefined>): string {
  return "/etc/claude-rc-launcher/installs";
}

/**
 * `stat` MUST NOT follow symlinks (use `lstatSync`). It returns `undefined` for a missing path and never throws for
 * ENOENT. `mode` carries the file-type bits.
 */
export interface RegistryIo {
  env: Record<string, string | undefined>;
  readFile(path: string): string;
  stat(path: string): { uid: number; mode: number } | undefined;
}

const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 1000;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

const logged = new Set<string>();

/** Forgets which lines were logged (tests). */
export function resetRegistryLog(): void {
  logged.clear();
}

/**
 * The client paths in the client registry, in order, or `[]`. It is a file that must be a regular file and its
 * directory a directory, both owned by root and not writable by group or others (setgid and sticky bits are
 * allowed), else nothing is trusted and one line is logged (once per process for the same message). Never throws.
 */
export function readRegisteredClients(io: RegistryIo, log: (line: string) => void = () => {}): string[] {
  const say = (line: string) => {
    if (logged.has(line)) return; // the node reads the file often: log each problem once
    logged.add(line);

    try {
      log(line);
    } catch {
      // a broken logger must not break the reader
    }
  };

  const file = registryPath(undefined, io.env);

  try {
    const st = io.stat(file);
    if (!st) return [];
    const dir = POSIX.dirname(file);
    const dst = io.stat(dir);
    const bad =
      untrusted(file, st, S_IFREG, "a regular file") ??
      (dst ? untrusted(dir, dst, S_IFDIR, "a directory") : `${dir} is missing`);

    if (bad) {
      say(`client registry ${file} ignored: ${bad}`);
      return [];
    }

    const text = io.readFile(file);

    if (typeof text !== "string") {
      say(`client registry ${file} ignored: it could not be read as text`);
      return [];
    }

    if (text.length > MAX_BYTES) {
      say(`client registry ${file} ignored: it is longer than ${MAX_BYTES} bytes`);
      return [];
    }

    return parse(text.replace(/^\uFEFF/, "")); // an old Notepad adds a BOM
  } catch (error) {
    say(`client registry ${file} ignored: cannot read it (${(error as Error).message})`);
    return [];
  }
}

function untrusted(item: string, st: { uid: number; mode: number }, type: number, what: string): string | undefined {
  if (!Number.isInteger(st.uid) || !Number.isInteger(st.mode)) return `${item} has no usable owner or mode`;
  if ((st.mode & S_IFMT) !== type) return `${item} is not ${what}`;
  if (st.uid !== 0) return `${item} is not owned by root`;
  if ((st.mode & 0o022) !== 0) return `${item} is writable by group or others`;
  return undefined;
}

function parse(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of text.split("\n")) {
    if (out.length >= MAX_ENTRIES) break;
    const line = raw.trim();
    if (!line.startsWith("client ")) continue; // blank lines, comments and unknown kinds
    const entry = line.slice("client ".length).trim();
    if (!validEntry(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }

  return out;
}

/** Whether `entry` is an acceptable client path: no control characters, absolute, no `..`, named claude-rc. */
function validEntry(entry: string): boolean {
  if (!entry || /[^\P{Cc}\u007f-\u009f]/u.test(entry)) return false;
  if (!POSIX.isAbsolute(entry)) return false;
  if (entry.endsWith("/")) return false;
  if (entry.split("/").includes("..")) return false;
  return POSIX.basename(entry) === "claude-rc";
}
