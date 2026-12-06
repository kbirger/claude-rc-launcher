// The command line of a Windows process, and its split into arguments. `bun:ffi` loads inside a function, so this file
// imports on Linux. The structure offsets below are for 64-bit Windows.
import { once, withProcess } from "./memory";

const PROCESS_COMMAND_LINE_INFORMATION = 60;
/** UNICODE_STRING: the length in bytes (u16) at 0, the buffer pointer at 8. The text follows it in the same buffer. */
const HEADER_BYTES = 16;
/** A command line has at most 32767 UTF-16 units. */
const MOST_BYTES = HEADER_BYTES + 65536;

const ntdll = once(async () => {
  const { dlopen, ptr } = await import("bun:ffi");
  const { symbols } = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  });
  return { nt: symbols, ptr };
});

type Ntdll = Awaited<ReturnType<typeof ntdll>>;

/**
 * The command line of `pid`, or undefined when the process cannot be opened or read. With `created`, a pid that now
 * names another process gives undefined.
 */
export async function readCommandLine(pid: number, created?: bigint): Promise<string | undefined> {
  const library = await ntdll();
  return withProcess(pid, created, (handle) => queryCommandLine(library, handle));
}

/** NtQueryInformationProcess gives an NTSTATUS: 0 is success. The first call only asks for the size. */
function queryCommandLine({ nt, ptr }: Ntdll, handle: bigint): string | undefined {
  const need = new Uint32Array(1);
  nt.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, null, 0, ptr(need));
  const size = need[0];
  if (size < HEADER_BYTES || size > MOST_BYTES) return undefined;

  const buffer = Buffer.alloc(size);
  const base = ptr(buffer);

  if (nt.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, base, size, ptr(need)) !== 0) {
    return undefined;
  }

  // The pointer is only compared, never followed: the text must be where this code reads it.
  if (buffer.readBigUInt64LE(8) !== BigInt(base) + BigInt(HEADER_BYTES)) return undefined;
  const length = buffer.readUInt16LE(0);
  if (length % 2 !== 0 || HEADER_BYTES + length > buffer.length) return undefined;
  return buffer.toString("utf16le", HEADER_BYTES, HEADER_BYTES + length);
}

const isBlank = (char: string | undefined): boolean => char === " " || char === "\t";

/**
 * Splits a command line as CommandLineToArgvW does. The program is read up to its closing quote, or up to a blank,
 * with no backslash rules. In the other arguments, 2n backslashes before a quote give n backslashes and the quote opens
 * or closes a quoted part. 2n+1 give n backslashes and a literal quote. Other backslashes are literal.
 */
export function splitCommandLine(line: string): string[] {
  const args: string[] = [];
  let index = skipBlanks(line, 0);
  if (index >= line.length) return args;

  const [program, afterProgram] = readProgram(line, index);
  args.push(program);
  index = skipBlanks(line, afterProgram);

  while (index < line.length) {
    const [argument, next] = readArgument(line, index);
    args.push(argument);
    index = skipBlanks(line, next);
  }

  return args;
}

function skipBlanks(line: string, start: number): number {
  let index = start;
  while (isBlank(line[index])) index++;
  return index;
}

function readProgram(line: string, start: number): [string, number] {
  if (line[start] === '"') {
    const close = line.indexOf('"', start + 1);
    const end = close === -1 ? line.length : close;
    return [line.slice(start + 1, end), end + 1];
  }

  let end = start;
  while (end < line.length && !isBlank(line[end])) end++;
  return [line.slice(start, end), end];
}

function readArgument(line: string, start: number): [string, number] {
  let out = "";
  let quoted = false;
  let index = start;

  while (index < line.length && (quoted || !isBlank(line[index]))) {
    const char = line[index];

    if (char === "\\") {
      const [slashes, next] = readBackslashes(line, index);
      out += slashes;
      index = next;
    } else if (char === '"') {
      quoted = !quoted;
      index++;
    } else {
      out += char;
      index++;
    }
  }

  return [out, index];
}

/** A run of backslashes at `start`, and where reading goes on. An escaped quote is part of the run. */
function readBackslashes(line: string, start: number): [string, number] {
  let end = start;
  while (line[end] === "\\") end++;
  const count = end - start;
  if (line[end] !== '"') return ["\\".repeat(count), end];
  const half = "\\".repeat(Math.floor(count / 2));
  return count % 2 === 1 ? [half + '"', end + 1] : [half, end];
}
