// Starts a process with a restricted copy of this process's own token (UAC-like): the Administrators group is
// deny-only, integrity is Medium and only SeChangeNotifyPrivilege is left. Windows only; no helper program.
// dlopen runs inside functions only, so this file imports safely on Linux.
import { dlopen, ptr, read, toArrayBuffer } from "bun:ffi";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Spawned, WinDeps } from "./WinInstances";

/** A token step failed. Permanent: trying again cannot help, and there is no fallback to the full token. */
export class RestrictedTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestrictedTokenError";
  }
}

const TOKEN_ALL_ACCESS = 0xf01ff;
const LUA_TOKEN = 0x4;
const DISABLE_MAX_PRIVILEGE = 0x1;
const TOKEN_OWNER = 4;
const TOKEN_DEFAULT_DACL = 6;
const TOKEN_INTEGRITY_LEVEL = 25;
const SE_GROUP_INTEGRITY = 0x20;
const GENERIC_ALL = 0x10000000;
const GENERIC_READ = 0x80000000;
const FILE_APPEND_DATA = 0x4;
const FILE_SHARE_READ_WRITE = 0x3;
const OPEN_ALWAYS = 4;
const OPEN_EXISTING = 3;
const STARTF_USESTDHANDLES = 0x100;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
const WAIT_TIMEOUT = 0x102;
const CREATE_UNICODE_ENVIRONMENT = 0x400;
const CREATE_NO_WINDOW = 0x08000000;
const WAIT_OBJECT_0 = 0;
const POLL_MS = 250;
const INVALID_HANDLE = 0xffffffffffffffffn;

let libs: ReturnType<typeof load> | undefined;

function load() {
  const k32 = dlopen("kernel32.dll", {
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetCurrentProcess: { args: [], returns: "u64" },
    WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
    GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    LocalFree: { args: ["u64"], returns: "u64" },
    InitializeProcThreadAttributeList: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    UpdateProcThreadAttribute: { args: ["ptr", "u32", "u64", "ptr", "u64", "ptr", "ptr"], returns: "i32" },
    DeleteProcThreadAttributeList: { args: ["ptr"], returns: "void" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
  }).symbols;
  const adv = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    SetTokenInformation: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    CreateRestrictedToken: { args: ["u64", "u32", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    GetLengthSid: { args: ["u64"], returns: "u32" },
    CheckTokenMembership: { args: ["u64", "u64", "ptr"], returns: "i32" },
    CreateProcessAsUserW: {
      args: ["u64", "ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
  }).symbols;
  const user = dlopen("userenv.dll", {
    CreateEnvironmentBlock: { args: ["ptr", "u64", "i32"], returns: "i32" },
    DestroyEnvironmentBlock: { args: ["u64"], returns: "i32" },
  }).symbols;
  return { k32, adv, user };
}

const api = () => (libs ??= load());

const wide = (text: string) => Buffer.from(text + "\0", "utf16le");

/** Quotes one argument by the rules of CommandLineToArgvW. */
function quoteArg(text: string): string {
  if (text !== "" && !/[\s"]/.test(text)) return text;
  let out = '"';
  let slashes = 0;

  for (const ch of text) {
    if (ch === "\\") {
      slashes++;
      continue;
    }

    if (ch === '"') out += "\\".repeat(slashes * 2 + 1) + '"';
    else out += "\\".repeat(slashes) + ch;
    slashes = 0;
  }

  return out + "\\".repeat(slashes * 2) + '"';
}

/** What the service token is. "unknown" means the check itself failed: that is not the same as "standard". */
export type AdminState = { state: "admin" } | { state: "standard" } | { state: "unknown"; reason: string };

/** Asks whether the Administrators group is enabled in this process's token. Off Windows the answer is "standard". */
export function serviceAdminState(): AdminState {
  if (process.platform !== "win32") return { state: "standard" };

  try {
    const { k32, adv } = api();
    const psid = new BigUint64Array(1);
    const sidStr = wide("S-1-5-32-544");

    if (!adv.ConvertStringSidToSidW(ptr(sidStr), ptr(psid))) {
      return { state: "unknown", reason: `ConvertStringSidToSidW failed (error ${k32.GetLastError()})` };
    }

    try {
      const member = new Uint32Array(1);

      if (!adv.CheckTokenMembership(0n, psid[0], ptr(member))) {
        return { state: "unknown", reason: `CheckTokenMembership failed (error ${k32.GetLastError()})` };
      }

      return { state: member[0] !== 0 ? "admin" : "standard" };
    } finally {
      k32.LocalFree(psid[0]);
    }
  } catch (error) {
    return {
      state: "unknown",
      reason: `token module cannot load: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** True when the Administrators group is enabled in this process's token. False when not, on failure and off Windows. */
export function serviceIsAdmin(): boolean {
  return serviceAdminState().state === "admin";
}

/**
 * Decides how sessions start. Fails closed: when the check could not tell, the node still offers the restricted
 * default and the (admin) entry, and restricted starts fail with the reason. It never runs sessions with the full token silently.
 */
export function planSessions(
  adminState: AdminState,
  makeRestricted: () => WinDeps["spawn"] = restrictedSpawn,
): { serviceIsAdmin: boolean; spawnRestricted?: WinDeps["spawn"]; log: string } {
  if (adminState.state === "admin") {
    return {
      serviceIsAdmin: true,
      spawnRestricted: makeRestricted(),
      log: "sessions run restricted by default (service account is an administrator)",
    };
  }

  if (adminState.state === "standard") {
    return { serviceIsAdmin: false, log: "sessions run as the service account (no administrator rights to drop)" };
  }

  const reason = adminState.reason;
  return {
    serviceIsAdmin: true,
    spawnRestricted: () => {
      throw new RestrictedTokenError(`cannot tell whether the service is an administrator: ${reason}`);
    },
    log: `cannot tell whether the service account is an administrator (${reason}): restricted sessions will fail, use the (admin) entry`,
  };
}

/** What `buildToken` has to give back when a step fails: handles to close, SIDs to free, and buffers to keep reachable. */
interface TokenBuild {
  /** SIDs that Windows allocated. They are freed at the end. */
  frees: bigint[];
  /** Handles that are closed when a step fails. */
  closeOnFail: bigint[];
  /** Buffers whose addresses are used later: they must stay reachable until the end. */
  keep: unknown[];
}

function failStep(what: string): never {
  throw new RestrictedTokenError(`${what} failed (error ${api().k32.GetLastError()})`);
}

/** The SID of the text form. The build frees it at the end. */
function sidOf(build: TokenBuild, text: string): bigint {
  const bigUint64Array = new BigUint64Array(1);
  const sw = wide(text);
  if (!api().adv.ConvertStringSidToSidW(ptr(sw), ptr(bigUint64Array))) failStep(`ConvertStringSidToSidW ${text}`);
  build.frees.push(bigUint64Array[0]);
  return bigUint64Array[0];
}

/** The token of this process. */
function openOwnToken(build: TokenBuild): bigint {
  const { k32, adv } = api();
  const bigUint64Array = new BigUint64Array(1);
  if (!adv.OpenProcessToken(k32.GetCurrentProcess(), TOKEN_ALL_ACCESS, ptr(bigUint64Array)))
    failStep("OpenProcessToken");
  const own = bigUint64Array[0];
  build.closeOnFail.push(own);
  return own;
}

/** The SID of the user of the token. It points into a buffer that the build keeps. */
function tokenUserSid(build: TokenBuild, own: bigint): bigint {
  const { adv } = api();
  const need = new Uint32Array(1);
  adv.GetTokenInformation(own, 1 /* TokenUser */, null, 0, ptr(need));
  const tu = Buffer.alloc(need[0]);
  if (!need[0] || !adv.GetTokenInformation(own, 1, ptr(tu), tu.length, ptr(need)))
    failStep("GetTokenInformation(TokenUser)");
  build.keep.push(tu);
  return tu.readBigUInt64LE(0); // points into tu
}

/** A restricted copy of `own` (UAC-like). `own` is closed afterwards. */
function restrictedCopy(build: TokenBuild, own: bigint): bigint {
  const { k32, adv } = api();
  const buffer = new BigUint64Array(1);
  if (!adv.CreateRestrictedToken(own, LUA_TOKEN | DISABLE_MAX_PRIVILEGE, 0, null, 0, null, 0, null, ptr(buffer)))
    failStep("CreateRestrictedToken");
  const tok = buffer[0];
  build.closeOnFail.push(tok);
  k32.CloseHandle(own);
  build.closeOnFail.splice(build.closeOnFail.indexOf(own), 1);
  return tok;
}

/** The default DACL of the token: the user and SYSTEM. Without this the child cannot open its own token. */
function defaultDacl(build: TokenBuild, userSid: bigint): Buffer {
  const { adv } = api();
  const sids = [userSid, sidOf(build, "S-1-5-18")];
  const sizes = sids.map((entry) => adv.GetLengthSid(entry));
  const aclSize = 8 + sizes.reduce((size, length) => size + 8 + length, 0);
  const acl = Buffer.alloc(aclSize);
  acl.writeUInt8(2, 0); // ACL_REVISION
  acl.writeUInt16LE(aclSize, 2);
  acl.writeUInt16LE(sids.length, 4);
  let off = 8;
  sids.forEach((entry, index) => {
    acl.writeUInt8(0, off); // ACCESS_ALLOWED_ACE_TYPE
    acl.writeUInt16LE(8 + sizes[index], off + 2);
    acl.writeUInt32LE(GENERIC_ALL, off + 4);
    Buffer.from(toArrayBuffer(Number(entry), 0, sizes[index])).copy(acl, off + 8);
    off += 8 + sizes[index];
  });
  return acl;
}

/** Sets the default DACL and the owner of the token: the user and SYSTEM. */
function setDaclAndOwner(build: TokenBuild, tok: bigint, userSid: bigint): void {
  const { adv } = api();
  const acl = defaultDacl(build, userSid);
  build.keep.push(acl); // its address goes into dd
  const dd = Buffer.alloc(8);
  dd.writeBigUInt64LE(BigInt(ptr(acl)), 0);
  if (!adv.SetTokenInformation(tok, TOKEN_DEFAULT_DACL, ptr(dd), 8)) failStep("SetTokenInformation(DefaultDacl)");
  const ow = Buffer.alloc(8);
  ow.writeBigUInt64LE(userSid, 0);
  if (!adv.SetTokenInformation(tok, TOKEN_OWNER, ptr(ow), 8)) failStep("SetTokenInformation(Owner)");
}

/** LUA_TOKEN leaves integrity at High: lower it to Medium. */
function lowerIntegrity(build: TokenBuild, tok: bigint): void {
  const tml = Buffer.alloc(16);
  tml.writeBigUInt64LE(sidOf(build, "S-1-16-8192"), 0);
  tml.writeUInt32LE(SE_GROUP_INTEGRITY, 8);
  if (!api().adv.SetTokenInformation(tok, TOKEN_INTEGRITY_LEVEL, ptr(tml), 16))
    failStep("SetTokenInformation(IntegrityLevel)");
}

/** Builds the restricted token. The caller closes it. Throws RestrictedTokenError. */
function buildToken(): bigint {
  const { k32 } = api();
  const build: TokenBuild = { frees: [], closeOnFail: [], keep: [] };

  try {
    const own = openOwnToken(build);
    const userSid = tokenUserSid(build, own);
    const tok = restrictedCopy(build, own);
    setDaclAndOwner(build, tok, userSid);
    lowerIntegrity(build, tok);
    build.closeOnFail.length = 0;
    return tok;
  } catch (error) {
    for (const hd of build.closeOnFail) k32.CloseHandle(hd);
    if (error instanceof RestrictedTokenError) throw error;
    throw new RestrictedTokenError(`token step failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    for (const free of build.frees) k32.LocalFree(free);
    build.keep;
  }
}

/**
 * Adds variables to an environment block. A name that exists is replaced, and the case of a name does not matter. The
 * block is sorted by name, as Windows does it, and ends with two zero characters. A name with `=` or a zero character
 * is refused, and so is a value with a zero character.
 */
export function mergeEnvBlock(entries: string[], extra: Record<string, string>): Buffer {
  const map = new Map<string, string>();

  for (const entry of entries) {
    // A name can start with `=` (`=C:`): the split is at the first `=` after the first character.
    const at = entry.indexOf("=", 1);
    if (at < 1) continue;
    map.set(entry.slice(0, at).toUpperCase(), entry);
  }

  for (const [name, value] of Object.entries(extra)) {
    if (name === "" || /[=\0]/.test(name) || value.includes("\0")) throw new Error("a bad environment variable");
    map.set(name.toUpperCase(), `${name}=${value}`);
  }

  const lines = [...map.entries()].sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0));
  return Buffer.from(lines.map(([, line]) => line).join("\0") + "\0\0", "utf16le");
}

/** Reads the entries of an environment block that Windows made. */
function readEnvBlock(block: bigint): string[] {
  const entries: string[] = [];
  const address = Number(block);
  let current: number[] = [];

  for (let offset = 0; ; offset += 2) {
    const unit = read.u16(address, offset);

    if (unit === 0) {
      if (current.length === 0) break;
      entries.push(String.fromCharCode(...current));
      current = [];
    } else current.push(unit);
  }

  return entries;
}

/** Starts each child with a restricted copy of this process's token. Output goes to `logFile` (appended). */
export function restrictedSpawn(): WinDeps["spawn"] {
  return (cmd, args, options): Spawned => {
    if (process.platform !== "win32") throw new RestrictedTokenError("restricted sessions need Windows");
    const { k32 } = api();
    mkdirSync(dirname(options.logFile), { recursive: true });
    const opened: bigint[] = [];

    try {
      const token = buildToken();
      opened.push(token);
      return startWithToken(token, opened, { cmd, args, ...options });
    } finally {
      // The child has its own copies of the token and the inherited handles.
      for (const handle of opened) k32.CloseHandle(handle);
      opened.length = 0;
    }
  };
}

/** What to start: the program, its arguments and folder, the log file for its output, and added variables. */
interface LaunchSpec {
  cmd: string;
  args: string[];
  cwd: string;
  logFile: string;
  env?: Record<string, string>;
}

/** The handles that the child inherits, and the buffers behind their addresses. */
interface StdHandles {
  hIn: bigint;
  hOut: bigint;
  /** Kept reachable until the process is created. */
  keep: unknown[];
}

/** The environment of the child: the block of the token, and the block of added variables that this function owns. */
interface ChildEnvironment {
  block: bigint;
  merged: Buffer | undefined;
}

/**
 * Starts the child with `token`. `opened` collects the handles that the caller closes at the end. The environment
 * block of the token is destroyed here.
 */
function startWithToken(token: bigint, opened: bigint[], spec: LaunchSpec): Spawned {
  const { user } = api();
  const block = createEnvironmentBlock(token);

  try {
    // Added variables: the block of the token plus these, in a block that this function owns.
    const merged =
      spec.env && Object.keys(spec.env).length > 0 ? mergeEnvBlock(readEnvBlock(block), spec.env) : undefined;
    const std = openStdHandles(spec.logFile, opened);
    const pi = createChildProcess(token, std, { block, merged }, spec);
    return watchProcess(pi);
  } finally {
    user.DestroyEnvironmentBlock(block);
  }
}

function createEnvironmentBlock(token: bigint): bigint {
  const { k32, user } = api();
  const pe = new BigUint64Array(1);

  if (!user.CreateEnvironmentBlock(ptr(pe), token, 0)) {
    throw new RestrictedTokenError(`CreateEnvironmentBlock failed (error ${k32.GetLastError()})`);
  }

  const block = pe.at(0);
  if (block === undefined) throw new RestrictedTokenError("CreateEnvironmentBlock returned no block");
  return block;
}

/** Inheritable handles: NUL for stdin, the log file for stdout and stderr. */
function openStdHandles(logFile: string, opened: bigint[]): StdHandles {
  const { k32 } = api();
  const sa = Buffer.alloc(24); // SECURITY_ATTRIBUTES: nLength, lpSecurityDescriptor, bInheritHandle
  sa.writeUInt32LE(24, 0);
  sa.writeUInt32LE(1, 16);
  const nulW = wide("NUL");
  const hIn = k32.CreateFileW(ptr(nulW), GENERIC_READ, FILE_SHARE_READ_WRITE, ptr(sa), OPEN_EXISTING, 0, 0n);
  if (hIn === INVALID_HANDLE || hIn === 0n) throw new Error(`cannot open NUL (error ${k32.GetLastError()})`);
  opened.push(hIn);
  const logW = wide(logFile);
  const hOut = k32.CreateFileW(ptr(logW), FILE_APPEND_DATA, FILE_SHARE_READ_WRITE, ptr(sa), OPEN_ALWAYS, 0, 0n);
  if (hOut === INVALID_HANDLE || hOut === 0n)
    throw new Error(`cannot open log file ${logFile} (error ${k32.GetLastError()})`);
  opened.push(hOut);
  return { hIn, hOut, keep: [sa, nulW, logW] };
}

/** An attribute list for one attribute. The caller deletes it. */
function newAttributeList(): Buffer {
  const { k32 } = api();
  const need = new BigUint64Array(1);
  k32.InitializeProcThreadAttributeList(null, 1, 0, ptr(need)); // fails by design and reports the size
  const attrs = Buffer.alloc(Number(need[0]));

  if (!need[0] || !k32.InitializeProcThreadAttributeList(ptr(attrs), 1, 0, ptr(need))) {
    throw new Error(`InitializeProcThreadAttributeList failed (error ${k32.GetLastError()})`);
  }

  return attrs;
}

/** STARTUPINFOEXW: STARTUPINFOW (104) + lpAttributeList. */
function startupInfo(std: StdHandles, attrs: Buffer): Buffer {
  const si = Buffer.alloc(112);
  si.writeUInt32LE(112, 0);
  si.writeUInt32LE(STARTF_USESTDHANDLES, 60);
  si.writeBigUInt64LE(std.hIn, 80);
  si.writeBigUInt64LE(std.hOut, 88);
  si.writeBigUInt64LE(std.hOut, 96);
  si.writeBigUInt64LE(BigInt(ptr(attrs)), 104);
  return si;
}

/** Creates the process as the token's user. Gives PROCESS_INFORMATION: hProcess, hThread, dwProcessId, dwThreadId. */
function createChildProcess(token: bigint, std: StdHandles, environment: ChildEnvironment, spec: LaunchSpec): Buffer {
  const { k32, adv } = api();
  // Only hIn and hOut are inherited: an explicit handle list, not every inheritable handle of the service.
  const handles = new BigUint64Array([std.hIn, std.hOut]);
  const attrs = newAttributeList();

  try {
    if (
      !k32.UpdateProcThreadAttribute(
        ptr(attrs),
        0,
        BigInt(PROC_THREAD_ATTRIBUTE_HANDLE_LIST),
        ptr(handles),
        16n,
        null,
        null,
      )
    ) {
      throw new Error(`UpdateProcThreadAttribute failed (error ${k32.GetLastError()})`);
    }

    const si = startupInfo(std, attrs);
    const pi = Buffer.alloc(24);
    const cmdline = wide([spec.cmd, ...spec.args].map(quoteArg).join(" "));
    const cwdW = wide(spec.cwd);
    const ok = adv.CreateProcessAsUserW(
      token,
      null,
      ptr(cmdline),
      null,
      null,
      1,
      CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
      environment.merged ? BigInt(ptr(environment.merged)) : environment.block,
      ptr(cwdW),
      ptr(si),
      ptr(pi),
    );
    [handles, cmdline, cwdW, si, std, environment]; // keep alive until CreateProcessAsUserW returned
    if (!ok) throw new Error(`CreateProcessAsUserW failed for ${spec.cmd} (error ${k32.GetLastError()})`);
    return pi;
  } finally {
    k32.DeleteProcThreadAttributeList(ptr(attrs));
  }
}

/** The process that `pi` describes: its id, and a promise of its exit code that comes from polling. */
function watchProcess(pi: Buffer): Spawned {
  const { k32 } = api();
  const hp = pi.readBigUInt64LE(0);
  k32.CloseHandle(pi.readBigUInt64LE(8));
  const pid = pi.readUInt32LE(16);

  const exited = new Promise<number>((resolve) => {
    const code = new Uint32Array(1);

    const tick = () => {
      const result = k32.WaitForSingleObject(hp, 0);

      if (result === WAIT_TIMEOUT) {
        setTimeout(tick, POLL_MS);
        return;
      }

      // Signaled: read the exit code. Any other result (WAIT_FAILED) ends the polling with -1.
      const got = result === WAIT_OBJECT_0 && k32.GetExitCodeProcess(hp, ptr(code));
      k32.CloseHandle(hp);
      resolve(got ? code[0] : -1);
    };

    setTimeout(tick, POLL_MS);
  });
  return { pid, exited };
}
