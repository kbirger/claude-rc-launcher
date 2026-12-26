import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { HostBinding } from "../../src/ssh/hostbinding";

// The bytes of an SSH login, made in code, and one login recorded from a real OpenSSH client. The builders here do not
// use the encoders of `agentproto.ts`, so that an error there does not hide itself.

/** A host key of a test. `sign` gives the whole signature blob: the name of the algorithm and the signature. */
export interface TestHostKey {
  type: string;
  blob: Uint8Array;
  sign: (data: Uint8Array) => Uint8Array;
}

export interface LoginFields {
  sessionId: Uint8Array;
  code: number;
  user: Uint8Array | string;
  service: string;
  method: string;
  signed: number;
  algorithm: string;
  keyBlob: Uint8Array;
  /** Only the host-bound method has it. */
  hostKey?: Uint8Array;
}

export const PLAIN = "publickey";
export const HOST_BOUND = "publickey-hostbound-v00@openssh.com";

export function bytes(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** An SSH string: a 4-byte length and the bytes. */
export function sshText(value: Uint8Array | string): Uint8Array {
  const content = Buffer.from(value as Uint8Array);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length);
  return bytes(length, content);
}

/** An SSH mpint of a number that is not negative: no extra zeros, and one zero when the first bit is set. */
export function mpint(value: Uint8Array): Uint8Array {
  const start = value.findIndex((byte) => byte !== 0);
  const short = start < 0 ? new Uint8Array(0) : value.subarray(start);
  return sshText(short[0] >= 0x80 ? bytes(Uint8Array.of(0), short) : short);
}

function jwkPart(key: KeyObject, name: "x" | "y" | "n" | "e"): Uint8Array {
  return Buffer.from(key.export({ format: "jwk" })[name] ?? "", "base64url");
}

export function ed25519HostKey(): TestHostKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const type = "ssh-ed25519";
  return {
    type,
    blob: bytes(sshText(type), sshText(jwkPart(publicKey, "x"))),
    sign: (data) => bytes(sshText(type), sshText(sign(null, data, privateKey))),
  };
}

const CURVE_HASH = { nistp256: "sha256", nistp384: "sha384", nistp521: "sha512" };
const CURVE_NAME = { nistp256: "P-256", nistp384: "P-384", nistp521: "P-521" };

export function ecdsaHostKey(curve: keyof typeof CURVE_HASH): TestHostKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: CURVE_NAME[curve] });
  const type = `ecdsa-sha2-${curve}`;
  const point = bytes(Uint8Array.of(4), jwkPart(publicKey, "x"), jwkPart(publicKey, "y"));
  return {
    type,
    blob: bytes(sshText(type), sshText(curve), sshText(point)),
    sign: (data) => {
      const raw = sign(CURVE_HASH[curve], data, { key: privateKey, dsaEncoding: "ieee-p1363" });
      const half = raw.length / 2;
      return bytes(sshText(type), sshText(bytes(mpint(raw.subarray(0, half)), mpint(raw.subarray(half)))));
    },
  };
}

const RSA_HASH = { "ssh-rsa": "sha1", "rsa-sha2-256": "sha256", "rsa-sha2-512": "sha512" };

/** An RSA host key that signs with `algorithm`. `ssh-rsa` is the old signature with SHA-1. */
export function rsaHostKey(algorithm: keyof typeof RSA_HASH): TestHostKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    type: "ssh-rsa",
    blob: bytes(sshText("ssh-rsa"), mpint(jwkPart(publicKey, "e")), mpint(jwkPart(publicKey, "n"))),
    sign: (data) => bytes(sshText(algorithm), sshText(sign(RSA_HASH[algorithm], data, privateKey))),
  };
}

/** The session id number `seed`. It has the 32 bytes of a SHA-256 key exchange. */
export function sessionIdOf(seed: number): Uint8Array {
  const id = Buffer.alloc(32, 0xa5);
  id.writeUInt32BE(seed);
  return new Uint8Array(id);
}

export function bindingOf(key: TestHostKey, sessionId = sessionIdOf(1)): HostBinding {
  return { hostKey: key.blob, sessionId, signature: key.sign(sessionId) };
}

/** The pinned line of a target: `<type> <base64>`. */
export function pinnedLine(key: Pick<TestHostKey, "type" | "blob">): string {
  return `${key.type} ${Buffer.from(key.blob).toString("base64")}`;
}

/** The data that a client asks the agent to sign for a login (RFC 4252, section 7). */
export function userauth(fields: LoginFields): Uint8Array {
  return bytes(
    sshText(fields.sessionId),
    Uint8Array.of(fields.code),
    sshText(fields.user),
    sshText(fields.service),
    sshText(fields.method),
    Uint8Array.of(fields.signed),
    sshText(fields.algorithm),
    sshText(fields.keyBlob),
    ...(fields.hostKey ? [sshText(fields.hostKey)] : []),
  );
}

const fromBase64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

/**
 * One login of OpenSSH 9.6 to an sshd with an ECDSA P-256 host key, as `root`. `bind` and `sign` are the whole payloads
 * of the `session-bind@openssh.com` and the sign request that the client sent to its agent. The keys were made for the
 * recording only.
 */
export const RECORDED = {
  account: "root",
  hostKey:
    "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBH2M/dW1Y6tFHbdoEcw0MqXXslk1WIHIq8bZLIMkHKPgPiLR6Sc9MsBcmsKMitEVpV60xZa226MWxOGwFUbnZgI=",
  keyBlob: fromBase64("AAAAC3NzaC1lZDI1NTE5AAAAIIsii33vdzOcxIFevA/l9WDCRawCupJ8Os5zFOqPmJ9/"),
  bind: fromBase64(
    "GwAAABhzZXNzaW9uLWJpbmRAb3BlbnNzaC5jb20AAABoAAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBH2M/dW1Y6tFHbdoEcw0MqXXslk1WIHIq8bZLIMkHKPgPiLR6Sc9MsBcmsKMitEVpV60xZa226MWxOGwFUbnZgIAAABAJz7d3RDaVXKRXJoJ1fPHinsaDvNsU5mGtJ617Q8fY1coA/6KajjmI7p9TzlU3cVGloKUMoyHnUAzBTnk96s7KwAAAGUAAAATZWNkc2Etc2hhMi1uaXN0cDI1NgAAAEoAAAAhAI5opTirIT9DxISN7W1cetC6dRLq0fHEeUkfjxx7MSiKAAAAIQDqnA62NIZxGVIwuJdYzd9CpYpsPAGQezxUh7mkbWmQpwA=",
  ),
  sign: fromBase64(
    "DQAAADMAAAALc3NoLWVkMjU1MTkAAAAgiyKLfe93M5zEgV68D+X1YMJFrAK6knw6znMU6o+Yn38AAAE5AAAAQCc+3d0Q2lVykVyaCdXzx4p7Gg7zbFOZhrSete0PH2NXKAP+imo45iO6fU85VN3FRpaClDKMh51AMwU55PerOysyAAAABHJvb3QAAAAOc3NoLWNvbm5lY3Rpb24AAAAjcHVibGlja2V5LWhvc3Rib3VuZC12MDBAb3BlbnNzaC5jb20BAAAAC3NzaC1lZDI1NTE5AAAAMwAAAAtzc2gtZWQyNTUxOQAAACCLIot973cznMSBXrwP5fVgwkWsArqSfDrOcxTqj5iffwAAAGgAAAATZWNkc2Etc2hhMi1uaXN0cDI1NgAAAAhuaXN0cDI1NgAAAEEEfYz91bVjq0Udt2gRzDQypdeyWTVYgcirxtksgyQco+A+ItHpJz0ywFyawoyK0RWlXrTFlrbboxbE4bAVRudmAgAAAAA=",
  ),
};
