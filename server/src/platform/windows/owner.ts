// The user that a Windows process runs as, as a SID string. `bun:ffi` loads inside a function, so this file imports on
// Linux. It reads TokenUser the way token.ts does, but with a query-only token of any process.
import { kernel32, once, withProcess } from "./memory";

const TOKEN_QUERY = 0x8;
const TOKEN_USER = 1;
/** TOKEN_USER: the SID pointer at 0, the attributes at 8, then padding. The SID follows in the same buffer. */
const HEADER_BYTES = 16;
const MOST_BYTES = 1024;
const SID_HEADER_BYTES = 8;
const MOST_SUB_AUTHORITIES = 15;

const advapi32 = once(async () => {
  const { dlopen, ptr } = await import("bun:ffi");
  const { symbols } = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  });
  return { adv: symbols, ptr };
});

type Advapi32 = Awaited<ReturnType<typeof advapi32>>;

/**
 * The SID of the user of `pid`, such as `S-1-5-21-…-1001`. Undefined when the process or its token cannot be opened or
 * read. With `created`, a pid that now names another process gives undefined.
 */
export async function ownerSid(pid: number, created?: bigint): Promise<string | undefined> {
  const library = await advapi32();
  const { k32 } = await kernel32();

  return withProcess(pid, created, (handle) => {
    const out = new BigUint64Array(1);
    if (!library.adv.OpenProcessToken(handle, TOKEN_QUERY, library.ptr(out))) return undefined;
    const token = out[0];

    try {
      return tokenUser(library, token);
    } finally {
      k32.CloseHandle(token);
    }
  });
}

/** GetTokenInformation fails on purpose the first time and reports the size. */
function tokenUser({ adv, ptr }: Advapi32, token: bigint): string | undefined {
  const need = new Uint32Array(1);
  adv.GetTokenInformation(token, TOKEN_USER, null, 0, ptr(need));
  const size = need[0];
  if (size < HEADER_BYTES + SID_HEADER_BYTES || size > MOST_BYTES) return undefined;

  const buffer = Buffer.alloc(size);
  const base = ptr(buffer);
  if (!adv.GetTokenInformation(token, TOKEN_USER, base, size, ptr(need))) return undefined;
  // The pointer is only used to find the SID inside the buffer, never followed.
  return sidText(buffer, Number(buffer.readBigUInt64LE(0)) - base);
}

/** The SID at `offset` as text, or undefined when it does not lie fully inside the buffer. */
export function sidText(buffer: Buffer, offset: number): string | undefined {
  if (!Number.isInteger(offset) || offset < HEADER_BYTES || offset + SID_HEADER_BYTES > buffer.length) return undefined;
  const revision = buffer[offset];
  const count = buffer[offset + 1];
  if (revision !== 1 || count > MOST_SUB_AUTHORITIES) return undefined;
  if (offset + SID_HEADER_BYTES + 4 * count > buffer.length) return undefined;

  const authority = buffer.readUIntBE(offset + 2, 6);
  const subs = Array.from({ length: count }, (_unused, index) =>
    buffer.readUInt32LE(offset + SID_HEADER_BYTES + 4 * index),
  );
  return ["S", revision, authority, ...subs].join("-");
}
